'use strict';
// hostctl server status | plan | apply [--yes] | bootstrap [--run | --duo]
// server/server.yaml is the desired state at Hetzner (name, backups, protection, Cloud
// Firewall). What runs on the machine is server/bootstrap.sh, which you run as root (see `server bootstrap`).

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');
const hetzner = require('../hetzner');
const bundle = require('../bundle');
const { KNOWN_HOSTS } = require('../ssh');
const { plainSettings } = require('../settings');

const { SERVER_CODE, SERVER_CONFIG } = require('../paths');
const ANY = ['0.0.0.0/0', '::/0'];

function loadServer() {
  const text = fs.readFileSync(path.join(SERVER_CONFIG, 'server.yaml'), 'utf8');
  const doc = YAML.parse(text);
  for (const k of ['name', 'id', 'project', 'ipv4']) if (!doc[k]) throw new Error(`server/server.yaml: ${k} is missing`);
  // Also the machine's hostname (bootstrap.sh reads it), so keep it a plain one.
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(doc.name)) throw new Error(`server/server.yaml: name "${doc.name}" is not a plain hostname`);
  if (doc.admin_user !== undefined && (!/^[a-z_][a-z0-9_-]*$/.test(String(doc.admin_user)) || ['root', 'deploy', 'bootstrap'].includes(doc.admin_user))) throw new Error(`server/server.yaml: admin_user "${doc.admin_user}" can't be used`);
  if (doc.duo_user !== undefined && !/^[A-Za-z0-9._@-]+$/.test(String(doc.duo_user))) throw new Error(`server/server.yaml: duo_user "${doc.duo_user}" is not a plain Duo username`);
  if (doc.protection !== undefined && typeof doc.protection !== 'boolean') throw new Error('server/server.yaml: protection must be true or false');
  plainSettings('server/server.yaml', text, doc, ['name', 'timezone', 'admin_user', 'duo_user']);
  const rules = (doc.firewall?.rules || []).map((r) => ({
    direction: 'in',
    protocol: String(r.protocol),
    ...(r.port ? { port: String(r.port) } : {}),
    source_ips: r.source_ips || ANY,
    description: r.description || null,
  }));
  return { ...doc, firewall: doc.firewall ? { name: doc.firewall.name, rules } : null };
}

// Rules compared without descriptions or source order.
const ruleKey = (r) => `${r.direction} ${r.protocol} ${r.port || '-'} ${[...(r.source_ips || [])].sort().join(',')}`;
const sameRules = (a, b) => JSON.stringify(a.map(ruleKey).sort()) === JSON.stringify(b.map(ruleKey).sort());

async function current(want) {
  const h = hetzner.forProject(want.project);
  const { server } = await h.request('GET', `/servers/${want.id}`);
  // The id and the address identify the server; a different name is a rename (see changesFor).
  if (server.public_net.ipv4.ip !== want.ipv4) throw new Error(`server ${want.id} has IPv4 ${server.public_net.ipv4.ip}, but server.yaml says ${want.ipv4}`);
  const fws = want.firewall ? (await h.request('GET', `/firewalls?name=${encodeURIComponent(want.firewall.name)}`)).firewalls : [];
  return { h, server, firewall: fws[0] || null };
}

function changesFor(want, { server, firewall }) {
  const changes = [];
  if (want.name && server.name !== want.name) changes.push({ op: 'rename', from: server.name });
  const backupsOn = !!server.backup_window;
  if (want.backups !== undefined && !!want.backups !== backupsOn) changes.push({ op: want.backups ? 'enable_backup' : 'disable_backup' });
  // Hetzner accepts only the same value for delete and rebuild, so server.yaml has one switch.
  if (want.protection !== undefined) {
    const p = server.protection || {};
    if (!!p.delete !== want.protection || !!p.rebuild !== want.protection) changes.push({ op: want.protection ? 'protect' : 'unprotect' });
  }
  if (want.firewall) {
    if (!firewall) changes.push({ op: 'create_firewall' });
    else {
      if (!sameRules(want.firewall.rules, firewall.rules)) changes.push({ op: 'set_rules', firewall });
      const applied = (firewall.applied_to || []).some((a) => a.type === 'server' && a.server?.id === want.id);
      if (!applied) changes.push({ op: 'apply_firewall', firewall });
    }
  }
  return changes;
}

function describe(c, want) {
  switch (c.op) {
    case 'rename': return `~ rename the server ${c.from} -> ${want.name} (its own hostname follows at the next bootstrap run)`;
    case 'enable_backup': return '+ turn on Hetzner backups (7 daily images, +20% of the server price)';
    case 'disable_backup': return '- turn off Hetzner backups (existing backup images are deleted)';
    case 'protect': return `+ turn on delete and rebuild protection for ${want.name}`;
    case 'unprotect': return `- turn off delete and rebuild protection for ${want.name} (it can then be deleted or rebuilt, backups included)`;
    case 'create_firewall': return `+ create Cloud Firewall "${want.firewall.name}" (${want.firewall.rules.map((r) => `${r.protocol}${r.port ? ` ${r.port}` : ''}`).join(', ')} in) and attach it to ${want.name}`;
    case 'set_rules': return `~ Cloud Firewall "${want.firewall.name}" rules -> ${want.firewall.rules.map((r) => `${r.protocol}${r.port ? ` ${r.port}` : ''}`).join(', ')}`;
    case 'apply_firewall': return `+ attach Cloud Firewall "${want.firewall.name}" to ${want.name}`;
    default: return c.op;
  }
}

// Waits for a Hetzner action to finish, so apply reports real results.
async function waitFor(h, action) {
  for (let i = 0; i < 60 && action && action.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    action = (await h.request('GET', `/actions/${action.id}`)).action;
  }
  if (action?.status === 'running') throw new Error(`action ${action.command} is still running after 2 minutes; see "hostctl server plan" in a while`);
  if (action?.status === 'error') throw new Error(`action ${action.command} failed: ${action.error?.message}`);
}

async function status() {
  const want = loadServer();
  const { server, firewall } = await current(want);
  const t = server.server_type;
  const price = t.prices.find((p) => p.location === (server.location?.name || want.location))?.price_monthly?.net;
  console.log(`${server.name} (id ${server.id}): ${t.name}, ${t.cores} vCPU/${t.memory} GB/${t.disk} GB, ${server.location?.name}, ${server.status}`);
  console.log(`  ${server.public_net.ipv4.ip} / ${server.public_net.ipv6?.ip}, image ${server.image?.description}, ${price ? `€${Number(price).toFixed(2)}/month excl. VAT` : ''}`);
  console.log(`  backups: ${server.backup_window ? `on (window ${server.backup_window})` : 'off'}`);
  const p = server.protection || {};
  console.log(`  protection: ${p.delete && p.rebuild ? 'on (delete and rebuild)' : p.delete ? 'delete only' : p.rebuild ? 'rebuild only' : 'off'}`);
  console.log(`  firewall: ${firewall ? `${firewall.name}, ${firewall.rules.length} rule(s), attached: ${(firewall.applied_to || []).some((a) => a.server?.id === server.id) ? 'yes' : 'no'}` : 'none'}`);
  const changes = changesFor(want, { server, firewall });
  console.log(`  server.yaml: ${changes.length ? `${changes.length} change(s) pending, run "hostctl server plan"` : 'in sync'}`);
}

async function plan() {
  const want = loadServer();
  const cur = await current(want);
  const changes = changesFor(want, cur);
  console.log(`${want.name}: ${changes.length ? `${changes.length} change(s)` : 'no changes'}`);
  for (const c of changes) console.log(`  ${describe(c, want)}`);
  return { want, cur, changes };
}

async function apply(opts) {
  const { want, cur, changes } = await plan();
  if (!changes.length) return;
  if (!opts.yes) return console.log('\nDry run. Re-run with --yes to apply.');
  const { h } = cur;
  for (const c of changes) {
    if (c.op === 'rename') await h.request('PUT', `/servers/${want.id}`, { name: want.name });
    if (c.op === 'enable_backup') await waitFor(h, (await h.request('POST', `/servers/${want.id}/actions/enable_backup`)).action);
    if (c.op === 'disable_backup') await waitFor(h, (await h.request('POST', `/servers/${want.id}/actions/disable_backup`)).action);
    if (c.op === 'protect' || c.op === 'unprotect') {
      const on = c.op === 'protect';
      await waitFor(h, (await h.request('POST', `/servers/${want.id}/actions/change_protection`, { delete: on, rebuild: on })).action);
    }
    if (c.op === 'create_firewall') {
      const res = await h.request('POST', '/firewalls', { name: want.firewall.name, rules: want.firewall.rules, apply_to: [{ type: 'server', server: { id: want.id } }] });
      for (const a of res.actions || []) await waitFor(h, a);
    }
    if (c.op === 'set_rules') {
      const res = await h.request('POST', `/firewalls/${c.firewall.id}/actions/set_rules`, { rules: want.firewall.rules });
      for (const a of res.actions || []) await waitFor(h, a);
    }
    if (c.op === 'apply_firewall') {
      const res = await h.request('POST', `/firewalls/${c.firewall.id}/actions/apply_to_resources`, { apply_to: [{ type: 'server', server: { id: want.id } }] });
      for (const a of res.actions || []) await waitFor(h, a);
    }
    console.log(`  done ${describe(c, want)}`);
  }
}

// `--run`: the owner runs it in a terminal. One ssh login as the admin user (admin_user in server.yaml)
// with its own key carries server/ inside the command (lib/bundle.js) and runs bootstrap.sh with sudo,
// so you type the key's passphrase once and the sudo password once. An agent can't run it: no
// terminal, no passphrase, and deploy's key isn't accepted for the admin user.
function runBootstrap(host, admin, own) {
  if (!fs.existsSync(own)) throw new Error(`no ${own}: --run logs in with ${admin}'s own key (make one with ssh-keygen, put its .pub in server/authorized_keys.admin)`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('run this yourself, in a terminal (on Windows: PowerShell, not Git Bash): it asks for your key\'s passphrase and your sudo password');
  // On Windows, Windows' own ssh.exe: Git's ssh cuts a command this long short and still exits 0.
  let ssh = 'ssh';
  if (process.platform === 'win32') {
    ssh = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (!fs.existsSync(ssh)) throw new Error(`${ssh} not found: --run needs Windows' OpenSSH client (Settings → Optional features)`);
  }
  const { files, tar } = packServer();
  const command = bundle.remoteCommand(tar);
  console.log(`Bootstrapping ${host} as ${admin}: ${files.length} files from server/ (${tar.length} bytes packed).`);
  console.log('Enter your key\'s passphrase, then your sudo password on the server.\n');
  const args = ['-i', own.replace(/\\/g, '/'), '-o', 'IdentitiesOnly=yes', '-o', `UserKnownHostsFile="${KNOWN_HOSTS}"`, '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15', '-t', `${admin}@${host}`, command];
  const r = spawnSync(ssh, args, { stdio: 'inherit' });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`bootstrap ended with exit ${r.status} (see above)`);
}

// server/ as the server gets it. An app's compose file runs as root's: check its shape before it leaves.
function packServer() {
  for (const n of require('../apps').listApps()) require('../apps').loadApp(n);
  return bundle.pack(SERVER_CODE, SERVER_CONFIG);
}

// `--duo` (optional, duo_user in server.yaml): an agent may run this. It logs in as `bootstrap` with
// ~/.ssh/sitekeeper_bootstrap, whose only command is sitekeeper-bootstrap (server/sbin): server/ goes along
// on stdin, and the server runs bootstrap.sh only after duo_user approves a Duo push. The push doesn't name
// the run (Duo Mobile shows only the application, time and user): the fingerprint here and in the server's
// log tells runs apart afterwards.
const BOOTSTRAP_KEY = 'sitekeeper_bootstrap';
const fingerprint = (tar) => require('node:crypto').createHash('sha256').update(tar).digest('hex').slice(0, 16); // as sitekeeper-bootstrap's: 64 bits

function runDuo(host, duoUser, home = os.homedir()) {
  if (!duoUser) throw new Error('--duo is off: set duo_user in server/server.yaml, then bootstrap once from a terminal (--run) to give the server its Duo keys');
  const key = path.join(home, '.ssh', BOOTSTRAP_KEY);
  if (!fs.existsSync(key)) throw new Error(`no ${key}: --duo logs in with the bootstrap key (server/authorized_keys.bootstrap)`);
  const { files, tar } = packServer();
  const fp = fingerprint(tar);
  console.log(`Bootstrapping ${host}: ${files.length} files from server/, run ${fp}.`);
  console.log(`${duoUser}: a Duo push is on its way. Approve it only if you asked for this run just now; deny any other.\n`);
  const args = ['-T', '-i', key.replace(/\\/g, '/'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', '-o', `UserKnownHostsFile="${KNOWN_HOSTS}"`, '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15', `bootstrap@${host}`];
  const r = spawnSync(require('../ssh').sshBinary(), args, { input: tar, stdio: ['pipe', 'inherit', 'inherit'] });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`run ${fp} ended with exit ${r.status} (see above)`);
}

// Prints the commands the owner runs: hostctl never logs in as root (see CLAUDE.md).
function bootstrap(opts = {}) {
  const srv = loadServer();
  const host = srv.ipv4;
  const admin = srv.admin_user || 'admin';
  // The admin user's own key, so the key hostctl uses can't log in as the user with sudo.
  const keyName = `sitekeeper_${admin}`;
  const own = path.join(os.homedir(), '.ssh', keyName);
  if (opts.run) return runBootstrap(host, admin, own);
  if (opts.duo) return runDuo(host, srv.duo_user);
  if (typeof opts.pack === 'string') {
    const { files, tar } = packServer();
    fs.writeFileSync(opts.pack, tar);
    return console.log(`Wrote ${opts.pack}: ${files.length} files from server/ (${tar.length} bytes).`);
  }
  const id = fs.existsSync(own) ? ` -i ~/.ssh/${keyName} -o IdentitiesOnly=yes` : '';
  const unpack = 'rm -rf sitekeeper-server && mkdir -m 700 sitekeeper-server && tar -xzf sitekeeper-server.tgz -C sitekeeper-server --no-same-owner';
  if (id) {
    console.log(`Run this yourself, in a terminal (on Windows: PowerShell, not Git Bash):

  bin/hostctl server bootstrap --run

It logs in once as ${admin} with ~/.ssh/${keyName} (host key checked against server/known_hosts),
brings server/ along inside the ssh command and runs bootstrap.sh with sudo.
The commands below do the same by hand.
`);
  }
  console.log(`Run these yourself (Git Bash or PowerShell). They pack server/, copy it to the server and run
bootstrap.sh as root. The first time, it asks you to choose a sudo password for your own user
"${admin}", and it turns root login off at the end. Later runs go through "${admin}" (the second form).

  bin/hostctl server bootstrap --pack sitekeeper-server.tgz

First run (as root):
  scp sitekeeper-server.tgz root@${host}:
  ssh -t root@${host} "${unpack} && bash sitekeeper-server/bootstrap.sh"

Later runs (root login is off by then):
  scp${id} sitekeeper-server.tgz ${admin}@${host}:
  ssh${id} -t ${admin}@${host} "${unpack} && sudo bash sitekeeper-server/bootstrap.sh"
${id ? `
The server learns that key from bootstrap itself: on the first run after you made it, leave out
"-i ~/.ssh/${keyName} -o IdentitiesOnly=yes" so the old key logs you in that one time.
` : `
No ~/.ssh/${keyName} yet, so these use the shared key. With your own key in
server/authorized_keys.admin, bootstrap gives ${admin} only that key.
`}`);
}

module.exports = async function server([sub], opts) {
  switch (sub) {
    case 'status': return status();
    case 'plan': return plan();
    case 'apply': return apply(opts);
    case 'bootstrap': return bootstrap(opts);
    default: throw new Error('usage: hostctl server status|plan|apply [--yes]|bootstrap [--run|--duo|--pack <file>]');
  }
};

module.exports.changesFor = changesFor;
module.exports.fingerprint = fingerprint;
module.exports.loadServer = loadServer;
module.exports.current = current;
