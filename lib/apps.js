'use strict';
// Apps: containers run with Docker compose on the server (server/apps/<name>/).
//
//   app.yaml       name, port (127.0.0.1:<port>, 4300-4399), uid (owns the data folder), sqlite (backed up),
//                  keep_backups (nightly copies kept, 14 if not set), secrets (the names `app secret` may
//                  set; none if not set), backup_files (what else in its data folder is fetched with the
//                  database, where copies are kept elsewhere)
//   compose.yaml   one service, in the shape checkCompose() allows
//
// bootstrap.sh (root, the owner) installs both into /etc/sitekeeper/apps/<name>/; deploy never writes
// them. Through sudo, deploy may only run server/sbin/sitekeeper-app: choose the image tag (deploy,
// rollback), set a secret, look (status, logs), back up and restore the database. So a compose file is checked here and in
// the tests, and reaches the server only through the owner's bootstrap run. Images may come only from
// app_registry in server.yaml (e.g. ghcr.io/you, or a list), with the tag sitekeeper-app sets.

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const { APPS_DIR, SERVER_CONFIG } = require('./paths');
const { plainSettings, secretNames, backupFiles } = require('./settings');
const NAME = /^[a-z][a-z0-9-]{0,30}$/;

// app_registry in server.yaml: a registry and namespace, like ghcr.io/you, or a list of them on one line. Read with
// a line match, so nothing else in server.yaml has to be valid for it. Returns a list; empty if there is none, or
// one of them isn't a registry and namespace.
const REGISTRY = /^[a-z0-9.-]+(?:\/[a-z0-9._-]+)+$/;
function appRegistries(file = path.join(SERVER_CONFIG, 'server.yaml')) {
  const m = fs.existsSync(file) && /^app_registry: *(?:\[([^\]\n]*)\]|([^\s#[]+)) *(?:#.*)?$/m.exec(fs.readFileSync(file, 'utf8'));
  const list = m ? (m[2] || m[1]).split(',').map((r) => r.trim()) : [];
  return list.every((r) => REGISTRY.test(r)) ? list : [];
}
// Their hosts (ghcr.io), which `hostctl app login` logs the server's Docker in to.
const registryHosts = (registries = appRegistries()) => [...new Set(registries.map((r) => r.split('/')[0]))];
const REGISTRY_USER = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const PORTS = [4300, 4399];
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function listApps() {
  if (!fs.existsSync(APPS_DIR)) return [];
  return fs.readdirSync(APPS_DIR).filter((d) => fs.existsSync(path.join(APPS_DIR, d, 'app.yaml'))).sort();
}

function loadApp(name) {
  if (!NAME.test(name || '')) throw new Error(`not an app name: ${name}`);
  const dir = path.join(APPS_DIR, name);
  if (!fs.existsSync(path.join(dir, 'app.yaml'))) throw new Error(`no server/apps/${name}/app.yaml`);
  const text = fs.readFileSync(path.join(dir, 'app.yaml'), 'utf8');
  const app = YAML.parse(text);
  if (app.name !== name) throw new Error(`server/apps/${name}/app.yaml: name is "${app.name}"`);
  if (!Number.isInteger(app.port) || app.port < PORTS[0] || app.port > PORTS[1]) throw new Error(`${name}: port must be ${PORTS[0]}-${PORTS[1]}`);
  // 10000 and up: never a real account on the host (deploy is 1000), so a container's files and
  // processes belong to no one there.
  if (!Number.isInteger(app.uid) || app.uid < 10000 || app.uid > 65533) throw new Error(`${name}: uid must be 10000-65533 (no host account has it)`);
  if (app.health !== undefined && !/^\/[\w./-]*$/.test(app.health)) throw new Error(`${name}: health must be a path like /healthz`);
  if (app.sqlite !== undefined && !/^[\w.-]+\.db$/.test(app.sqlite)) throw new Error(`${name}: sqlite must be a file name ending in .db`);
  if (app.keep_backups !== undefined && (!Number.isInteger(app.keep_backups) || app.keep_backups < 1 || app.keep_backups > 99)) throw new Error(`${name}: keep_backups must be a number from 1 to 99`);
  plainSettings(`server/apps/${name}/app.yaml`, text, app, ['uid', 'sqlite', 'keep_backups']);
  const secrets = secretNames(`server/apps/${name}/app.yaml`, text, app);
  const files = backupFiles(`server/apps/${name}/app.yaml`, text, app);
  if (files.length && !app.sqlite) throw new Error(`${name}: backup_files are fetched together with the database, so it needs sqlite too`);
  if (files.some((f) => f.startsWith(app.sqlite))) throw new Error(`${name}: ${app.sqlite} is backed up as the database; leave it out of backup_files`);
  const compose = YAML.parse(fs.readFileSync(path.join(dir, 'compose.yaml'), 'utf8'));
  checkCompose(compose, app);
  for (const other of listApps().filter((o) => o !== name)) {
    const o = YAML.parse(fs.readFileSync(path.join(APPS_DIR, other, 'app.yaml'), 'utf8'));
    if (o.port === app.port) throw new Error(`${name} and ${other} both use port ${app.port}`);
    // The uid owns the data folder: with the same one, each app could read the other's database.
    if (o.uid === app.uid) throw new Error(`${name} and ${other} both use uid ${app.uid}`);
  }
  return { ...app, secrets, backup_files: files, compose };
}

// Only what an app like tallykeeper needs. Anything else (privileged, cap_add, devices, host
// network or pid, other host paths, docker.sock, build, extra services) is refused, because
// whoever controls a compose file controls root on the server.
const SERVICE_KEYS = new Set(['image', 'restart', 'ports', 'env_file', 'environment', 'volumes', 'read_only', 'tmpfs', 'cap_drop', 'security_opt', 'user', 'command', 'init', 'stop_grace_period', 'healthcheck', 'pids_limit', 'mem_limit']);
function checkCompose(doc, app, registries = appRegistries()) {
  const fail = (m) => { throw new Error(`server/apps/${app.name}/compose.yaml: ${m}`); };
  if (!doc || typeof doc !== 'object') fail('empty');
  for (const k of Object.keys(doc)) if (k !== 'services') fail(`only "services" is allowed at the top (found "${k}")`);
  const names = Object.keys(doc.services || {});
  if (names.length !== 1 || names[0] !== app.name) fail(`exactly one service, named ${app.name}`);
  const s = doc.services[app.name];
  for (const k of Object.keys(s)) if (!SERVICE_KEYS.has(k)) fail(`"${k}" is not allowed`);
  if (!registries.length) fail('set app_registry in server/server.yaml (where app images may come from, e.g. ghcr.io/you, or a list: [ghcr.io/you, ghcr.io/other])');
  const image = String(s.image || '');
  if (!registries.some((r) => image.startsWith(`${r}/`) && /^[a-z0-9-]+:\$\{TAG(:\?[^}]*)?\}$/.test(image.slice(r.length + 1)))) fail(`image must be ${registries.join(' or ')}/<image>:\${TAG} (sitekeeper-app sets TAG)`);
  if (!['unless-stopped', 'always'].includes(s.restart)) fail('restart must be unless-stopped or always');
  const ports = s.ports || [];
  if (ports.length !== 1 || !new RegExp(`^127\\.0\\.0\\.1:${app.port}:\\d{1,5}$`).test(String(ports[0]))) fail(`ports must be exactly "127.0.0.1:${app.port}:<container port>"`);
  if (JSON.stringify(s.env_file || ['secrets.env']) !== '["secrets.env"]') fail('env_file may only be secrets.env');
  for (const [k, v] of Object.entries(s.environment || {})) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(k) || !/^[\x20-\x7e]*$/.test(String(v)) || /[$`\\"]/.test(String(v))) fail(`environment ${k} is not a plain value`);
  }
  // What the image runs instead of its own command. A list, so no shell or splitting is involved.
  if (s.command !== undefined && (!Array.isArray(s.command) || !s.command.length
    || !s.command.every((c) => typeof c === 'string' && /^[\x20-\x7e]+$/.test(c) && !/[$`\\"]/.test(c)))) fail('command must be a list of plain words');
  const data = `/srv/apps/${app.name}/data`;
  for (const v of s.volumes || []) if (typeof v !== 'string' || !new RegExp(`^${data.replace(/[./]/g, '\\$&')}:/[\\w/-]+$`).test(v)) fail(`volumes may only mount ${data}`);
  if (s.read_only !== true) fail('read_only must be true');
  for (const t of s.tmpfs || []) if (!/^\/[\w/-]+$/.test(t)) fail(`tmpfs ${t} is odd`);
  if (JSON.stringify(s.cap_drop) !== '["ALL"]') fail('cap_drop must be [ALL]');
  if (JSON.stringify(s.security_opt) !== '["no-new-privileges:true"]') fail('security_opt must be [no-new-privileges:true]');
  if (s.user !== `${app.uid}:${app.uid}`) fail(`user must be "${app.uid}:${app.uid}" (the uid in app.yaml)`);
  // Limits, so one app gone wrong (or taken over) can't fork or eat the whole server.
  if (!Number.isInteger(s.pids_limit) || s.pids_limit < 1 || s.pids_limit > 4096) fail('pids_limit must be a number from 1 to 4096');
  if (!/^[1-9][0-9]*[mg]$/.test(String(s.mem_limit ?? ''))) fail('mem_limit must be like 256m or 1g');
  return true;
}

module.exports = { NAME, appRegistries, registryHosts, REGISTRY_USER, listApps, loadApp, checkCompose, TAG };
