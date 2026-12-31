'use strict';
// hostctl server status | plan | apply [--yes] | trust | bootstrap [--first | --run | --duo]
// server/server.yaml is the desired state at Hetzner (name, backups, protection, Cloud
// Firewall). What runs on the machine is server/bootstrap.sh, which you run as root (see `server bootstrap`).

const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');
const apps = require('../apps');
const hetzner = require('../hetzner');
const bundle = require('../bundle');
const prompt = require('../prompt');
const { HOST_OPTS, KNOWN_HOSTS, EXAMPLE_IPV4, sshBinary, sshTool } = require('../ssh');
const { plainSettings } = require('../settings');

const { SERVER_CODE, SERVER_CONFIG } = require('../paths');
const ANY = ['0.0.0.0/0', '::/0'];

function loadServer() {
  const text = fs.readFileSync(path.join(SERVER_CONFIG, 'server.yaml'), 'utf8');
  const doc = YAML.parse(text);
  for (const k of ['name', 'id', 'project', 'ipv4']) if (!doc[k]) throw new Error(`server/server.yaml: ${k} is missing`);
  // Also the machine's hostname (bootstrap.sh reads it), so keep it a plain one.
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(doc.name)) throw new Error(`server/server.yaml: name "${doc.name}" is not a plain hostname`);
  if (doc.admin_user !== undefined && (!/^[a-z_][a-z0-9_-]*$/.test(String(doc.admin_user)) || ['root', 'deploy', 'bootstrap', 'offsite'].includes(doc.admin_user))) throw new Error(`server/server.yaml: admin_user "${doc.admin_user}" can't be used`);
  if (doc.duo_user !== undefined && !/^[A-Za-z0-9._@-]+$/.test(String(doc.duo_user))) throw new Error(`server/server.yaml: duo_user "${doc.duo_user}" is not a plain Duo username`);
  if (doc.protection !== undefined && typeof doc.protection !== 'boolean') throw new Error('server/server.yaml: protection must be true or false');
  const closed = doc.nas_closed_ports;
  if (closed !== undefined && !(Array.isArray(closed) && closed.every((p) => Number.isInteger(p) && p > 0 && p < 65536))) throw new Error('server/server.yaml: nas_closed_ports must be a list of ports, like [80, 443, 5001], or [] for none');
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

// server.yaml as it comes with sitekeeper, not filled in yet.
const isExample = (srv) => srv.ipv4 === EXAMPLE_IPV4;
function ownServer() {
  const srv = loadServer();
  if (isExample(srv)) throw new Error("server/server.yaml still describes the example's server, not yours. hostctl setup fills it in (or do it by hand: hostctl doctor lists your servers)");
  return srv;
}

// The public keys in server/<file>, without its comments.
function publicKeys(file) {
  const f = path.join(SERVER_CONFIG, file);
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')) : [];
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
  const firewall = fws[0] || null;
  // Every other one on the server, also one that comes with a label.
  const others = [];
  for (const { id } of server.public_net.firewalls || []) {
    if (id !== firewall?.id) others.push((await h.request('GET', `/firewalls/${id}`)).firewall);
  }
  return { h, server, firewall, others };
}

function changesFor(want, { server, firewall, others = [] }) {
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
    // What each firewall lets in adds up, so another one can open a port that server.yaml keeps closed.
    for (const other of others) changes.push({ op: 'other_firewall', firewall: other });
  }
  return changes;
}

// Only the owner can say whether another firewall may go: plan and health name it, apply leaves it.
const byHand = (c) => c.op === 'other_firewall';

// "tcp 22, icmp"
const ports = (rules) => rules.map((r) => `${r.protocol}${r.port ? ` ${r.port}` : ''}`).join(', ');

function describe(c, want) {
  switch (c.op) {
    case 'rename': return `~ rename the server ${c.from} -> ${want.name} (its own hostname follows at the next bootstrap run)`;
    case 'enable_backup': return '+ turn on Hetzner backups (7 daily images, +20% of the server price)';
    case 'disable_backup': return '- turn off Hetzner backups (existing backup images are deleted)';
    case 'protect': return `+ turn on delete and rebuild protection for ${want.name}`;
    case 'unprotect': return `- turn off delete and rebuild protection for ${want.name} (it can then be deleted or rebuilt, backups included)`;
    case 'create_firewall': return `+ create Cloud Firewall "${want.firewall.name}" (${ports(want.firewall.rules)} in) and attach it to ${want.name}`;
    case 'set_rules': return `~ Cloud Firewall "${want.firewall.name}" rules -> ${ports(want.firewall.rules)}`;
    case 'apply_firewall': return `+ attach Cloud Firewall "${want.firewall.name}" to ${want.name}`;
    case 'other_firewall': return `! Cloud Firewall "${c.firewall.name}" (${ports(c.firewall.rules.filter((r) => r.direction === 'in')) || 'nothing'} in) is attached to ${want.name} too, and what each one lets in adds up. apply leaves it: detach it in the Hetzner Console`;
    default: return c.op;
  }
}

// Waits for a Hetzner action to finish, so apply reports real results.
async function waitFor(h, action) {
  for (let i = 0; i < 60 && action.status === 'running'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    action = (await h.request('GET', `/actions/${action.id}`)).action;
  }
  if (action.status === 'running') throw new Error(`action ${action.command} is still running after 2 minutes; see "hostctl server plan" in a while`);
  if (action.status === 'error') throw new Error(`action ${action.command} failed: ${action.error?.message}`);
}

async function status() {
  const want = ownServer();
  const { server, firewall, others } = await current(want);
  const t = server.server_type;
  const price = t.prices.find((p) => p.location === (server.location?.name || want.location))?.price_monthly?.net;
  console.log(`${server.name} (id ${server.id}): ${t.name}, ${t.cores} vCPU/${t.memory} GB/${t.disk} GB, ${server.location?.name}, ${server.status}`);
  console.log(`  ${server.public_net.ipv4.ip} / ${server.public_net.ipv6?.ip}, image ${server.image?.description}, ${price ? `€${Number(price).toFixed(2)}/month excl. VAT` : ''}`);
  console.log(`  backups: ${server.backup_window ? `on (window ${server.backup_window})` : 'off'}`);
  const p = server.protection || {};
  console.log(`  protection: ${p.delete && p.rebuild ? 'on (delete and rebuild)' : p.delete ? 'delete only' : p.rebuild ? 'rebuild only' : 'off'}`);
  console.log(`  firewall: ${firewall ? `${firewall.name}, ${firewall.rules.length} rule(s), attached: ${(firewall.applied_to || []).some((a) => a.server?.id === server.id) ? 'yes' : 'no'}` : 'none'}${others.map((f) => `; also attached: ${f.name}`).join('')}`);
  const changes = changesFor(want, { server, firewall, others }).filter((c) => !byHand(c));
  console.log(`  server.yaml: ${changes.length ? `${changes.length} change(s) pending, run "hostctl server plan"` : 'in sync'}`);
}

async function plan() {
  const want = ownServer();
  const cur = await current(want);
  const changes = changesFor(want, cur);
  const n = changes.filter((c) => !byHand(c)).length;
  console.log(`${want.name}: ${n ? `${n} change(s)` : 'no changes'}`);
  for (const c of changes) console.log(`  ${describe(c, want)}`);
  return { want, cur, changes };
}

async function apply(opts) {
  const planned = await plan();
  if (planned.changes.every(byHand)) return;
  if (!opts.yes) return console.log('\nDry run. Re-run with --yes to apply.');
  await applyChanges(planned);
}

// What plan() returned, made so.
async function applyChanges({ want, cur, changes }) {
  const { h } = cur;
  // One POST, and every action it starts waited for.
  const act = async (path, body) => {
    const { action, actions = [] } = await h.request('POST', path, body);
    for (const one of action ? [action] : actions) await waitFor(h, one);
  };
  const server = `/servers/${want.id}`;
  const applyTo = [{ type: 'server', server: { id: want.id } }];
  for (const c of changes.filter((x) => !byHand(x))) {
    if (c.op === 'rename') await h.request('PUT', server, { name: want.name });
    if (c.op === 'enable_backup' || c.op === 'disable_backup') await act(`${server}/actions/${c.op}`);
    if (c.op === 'protect' || c.op === 'unprotect') {
      const on = c.op === 'protect';
      await act(`${server}/actions/change_protection`, { delete: on, rebuild: on });
    }
    if (c.op === 'create_firewall') await act('/firewalls', { name: want.firewall.name, rules: want.firewall.rules, apply_to: applyTo });
    if (c.op === 'set_rules') await act(`/firewalls/${c.firewall.id}/actions/set_rules`, { rules: want.firewall.rules });
    if (c.op === 'apply_firewall') await act(`/firewalls/${c.firewall.id}/actions/apply_to_resources`, { apply_to: applyTo });
    console.log(`  done ${describe(c, want)}`);
  }
}

// --- trust: pin the server's host keys ------------------------------------

// Are its host keys pinned in server/known_hosts?
const pinned = (host) => spawnSync(sshTool('ssh-keygen'), ['-F', host, '-f', KNOWN_HOSTS]).status === 0;

// "ssh-ed25519 AAAA..." as ssh shows it: SHA256:...
const hostFingerprint = (blob) => `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`;

// ssh-keyscan's output -> [{ line, type, fingerprint }]
const scanned = (out) => out.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#')).map((line) => {
  const [, type, blob] = line.split(/\s+/);
  return { line, type, fingerprint: hostFingerprint(blob) };
});

// Asks the server for its host keys, shows them, and writes them to server/known_hosts once the owner says
// they're right. Nothing vouches for them but the owner: from then on ssh accepts these and no others.
// wait: how long a new server gets to start answering, in seconds.
async function trust({ wait = 0 } = {}) {
  const { ipv4: host } = ownServer();
  if (pinned(host)) {
    console.log(`server/known_hosts already has ${host}'s host keys. Only if you rebuilt the server: take its lines out of that file, then run this again.`);
    return;
  }
  if (!prompt.interactive()) throw new Error('run this yourself, in a terminal (on Windows: PowerShell, not Git Bash): it asks whether the host keys are right');
  const until = Date.now() + wait * 1000;
  let keys = [];
  for (;;) {
    const r = spawnSync(sshTool('ssh-keyscan'), ['-T', '10', '-t', 'ed25519,ecdsa,rsa', host], { encoding: 'utf8' });
    if (r.error) throw r.error;
    keys = scanned(r.stdout);
    if (keys.length || Date.now() > until) break;
    await new Promise((res) => setTimeout(res, 3000));
  }
  if (!keys.length) throw new Error(`${host} doesn't answer ssh (port 22). A new server needs a minute to start: is it running in the Hetzner Console, and is ipv4 in server/server.yaml right?`);
  console.log(`${host} shows these host keys, which are how your machine recognizes the server from now on:\n`);
  for (const k of keys) console.log(`  ${k.type}  ${k.fingerprint}`);
  console.log(`
This is the first contact, so nothing vouches for them yet. On a network you trust, with a server you just
made, most people accept them. To be certain, compare one of them on the server itself: Hetzner Console ->
your server -> the console icon at the top right, log in as root (Rescue -> Reset root password gives you a
password), and run
  ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
`);
  if (!await prompt.confirm('Trust them?', { fallback: false })) throw new Error('not trusted, so nothing was written');
  const old = fs.existsSync(KNOWN_HOSTS) ? fs.readFileSync(KNOWN_HOSTS, 'utf8') : '';
  fs.writeFileSync(KNOWN_HOSTS, `${old}${old && !old.endsWith('\n') ? '\n' : ''}${keys.map((k) => k.line).join('\n')}\n`);
  console.log(`Wrote server/known_hosts (${keys.length} host key(s)).`);
}

// --- bootstrap -------------------------------------------------------------

// `--run`: the owner runs it in a terminal. One ssh login as the admin user (admin_user in server.yaml)
// with its own key carries server/ inside the command (lib/bundle.js) and runs bootstrap.sh with sudo,
// so you type the key's passphrase once and the sudo password once. An agent can't run it: no
// terminal, no passphrase, and deploy's key isn't accepted for the admin user.
// `--first`: the same on a new server, as root with that same key (the one the server was ordered with).
// bootstrap.sh makes the users, asks for a sudo password and turns root's login off at the end.
function runBootstrap(host, admin, own, first = false) {
  const flag = first ? '--first' : '--run';
  if (!fs.existsSync(own)) throw new Error(`no ${own}: ${flag} logs in with ${admin}'s own key (make one with ssh-keygen, put its .pub in server/authorized_keys.admin)`);
  if (first && !pinned(host)) throw new Error(`server/known_hosts doesn't have ${host}'s host keys yet: hostctl server trust`);
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('run this yourself, in a terminal (on Windows: PowerShell, not Git Bash): it asks for your key\'s passphrase and your sudo password');
  // On Windows, Windows' own ssh.exe: Git's ssh cuts a command this long short and still exits 0.
  let ssh = 'ssh';
  if (process.platform === 'win32') {
    ssh = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH', 'ssh.exe');
    if (!fs.existsSync(ssh)) throw new Error(`${ssh} not found: --run needs Windows' OpenSSH client (Settings → Optional features)`);
  }
  const { files, tar } = packServer();
  const command = bundle.remoteCommand(tar);
  const user = first ? 'root' : admin;
  console.log(`Bootstrapping ${host} as ${user}: ${files.length} files from server/ (${tar.length} bytes packed).`);
  console.log(first
    ? `Enter your key's passphrase. A few minutes in, choose a sudo password for ${admin}, your own user on the server.\n`
    : 'Enter your key\'s passphrase, then your sudo password on the server.\n');
  const args = ['-i', own.replace(/\\/g, '/'), '-o', 'IdentitiesOnly=yes', ...HOST_OPTS, '-t', `${user}@${host}`, command];
  const r = spawnSync(ssh, args, { stdio: 'inherit' });
  if (r.error) throw r.error;
  // 255 is ssh's own: it didn't get in, or lost the connection.
  if (r.status === 255) {
    throw new Error(first
      ? `ssh stopped (see above). If it says "Permission denied", root doesn't take ${own}: either the server was ordered without that key (${path.basename(own)}.pub; delete the server, if it's new and empty, and order it again with the key), or it has been bootstrapped before (then: hostctl server bootstrap --run). If the connection was lost, run this again: it's safe to repeat`
      : `ssh stopped (see above). If it says "Permission denied" and the server has never been bootstrapped: hostctl server bootstrap --first. If the connection was lost, run this again: it's safe to repeat`);
  }
  if (r.status !== 0) throw new Error(`bootstrap ended with exit ${r.status} (see above). Once what it names is fixed, run it again: it's safe to repeat`);
}

// server/ as the server gets it. An app's compose file runs as root's: check its shape before it leaves.
function packServer() {
  if (!publicKeys('authorized_keys').length) throw new Error('server/authorized_keys holds no key, so hostctl could never log in: hostctl setup makes one (or by hand: ssh-keygen -t ed25519 -f ~/.ssh/sitekeeper_deploy, and paste the .pub)');
  for (const n of apps.listApps()) apps.loadApp(n);
  return bundle.pack(SERVER_CODE, SERVER_CONFIG);
}

// `--duo` (optional, duo_user in server.yaml): an agent may run this. It logs in as `bootstrap` with
// ~/.ssh/sitekeeper_bootstrap, whose only command is sitekeeper-bootstrap (server/sbin): server/ goes along
// on stdin, and the server runs bootstrap.sh only after duo_user approves a Duo push. The push doesn't name
// the run (Duo Mobile shows only the application, time and user): the fingerprint here and in the server's
// log tells runs apart afterwards.
const BOOTSTRAP_KEY = 'sitekeeper_bootstrap';
const fingerprint = (tar) => createHash('sha256').update(tar).digest('hex').slice(0, 16); // as sitekeeper-bootstrap's: 64 bits

function runDuo(host, duoUser, home = os.homedir()) {
  if (!duoUser) throw new Error('--duo is off: set duo_user in server/server.yaml, then bootstrap once from a terminal (--run) to give the server its Duo keys');
  const key = path.join(home, '.ssh', BOOTSTRAP_KEY);
  if (!fs.existsSync(key)) throw new Error(`no ${key}: --duo logs in with the bootstrap key (server/authorized_keys.bootstrap)`);
  const { files, tar } = packServer();
  const fp = fingerprint(tar);
  console.log(`Bootstrapping ${host}: ${files.length} files from server/, run ${fp}.`);
  console.log(`${duoUser}: a Duo push is on its way. Approve it only if you asked for this run just now; deny any other.\n`);
  const args = ['-T', '-i', key.replace(/\\/g, '/'), '-o', 'IdentitiesOnly=yes', '-o', 'BatchMode=yes', ...HOST_OPTS, '-o', 'ServerAliveInterval=15', `bootstrap@${host}`];
  const r = spawnSync(sshBinary(), args, { input: tar, stdio: ['pipe', 'inherit', 'inherit'] });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`run ${fp} ended with exit ${r.status} (see above)`);
}

// The admin user's own key, so the key hostctl uses can't log in as the user with sudo.
const adminKey = (srv) => path.join(os.homedir(), '.ssh', `sitekeeper_${srv.admin_user || 'admin'}`);

// Prints the commands the owner runs: hostctl never logs in as root (see CLAUDE.md).
function bootstrap(opts) {
  if ([opts.first, opts.run, opts.duo].filter(Boolean).length > 1) throw new Error('--first, --run and --duo are three ways to do it: give one of them');
  const srv = ownServer();
  const host = srv.ipv4;
  const admin = srv.admin_user || 'admin';
  const own = adminKey(srv);
  const keyName = path.basename(own);
  if (opts.first) return runBootstrap(host, admin, own, true);
  if (opts.run) return runBootstrap(host, admin, own);
  if (opts.duo) return runDuo(host, srv.duo_user);
  if (opts.pack) {
    const { files, tar } = packServer();
    fs.writeFileSync(opts.pack, tar);
    return console.log(`Wrote ${opts.pack}: ${files.length} files from server/ (${tar.length} bytes).`);
  }
  const id = fs.existsSync(own) ? ` -i ~/.ssh/${keyName} -o IdentitiesOnly=yes` : '';
  const unpack = 'rm -rf sitekeeper-server && mkdir -m 700 sitekeeper-server && tar -xzf sitekeeper-server.tgz -C sitekeeper-server --no-same-owner';
  if (id) {
    console.log(`Run this yourself, in a terminal (on Windows: PowerShell, not Git Bash):

  bin/hostctl server bootstrap --first    a new server: logs in as root, whose login it turns off at the end
  bin/hostctl server bootstrap --run      every later time: logs in as ${admin}, with your sudo password

It logs in once with ~/.ssh/${keyName} (host key checked against server/known_hosts), brings server/ along
inside the ssh command and runs bootstrap.sh as root. The commands below do the same by hand.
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
    case 'trust': return trust();
    case 'bootstrap': return bootstrap(opts);
    default: throw new Error('usage: hostctl server status|plan|apply [--yes]|trust|bootstrap [--first|--run|--duo|--pack <file>]');
  }
};

Object.assign(module.exports, { ownServer, byHand, changesFor, describe, plan, applyChanges, trust, pinned, scanned, isExample, publicKeys, adminKey, runBootstrap });
module.exports.fingerprint = fingerprint;
module.exports.loadServer = loadServer;
module.exports.current = current;
