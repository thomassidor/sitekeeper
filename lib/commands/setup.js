'use strict';
// hostctl setup [--check]: from an empty folder to a first site that is live, one step at a time. It asks only
// for what it can't find out. Every step starts by looking at how things are, so it can be stopped and run
// again at any point, on another day too, and on a finished setup it changes nothing. It never replaces a key,
// a token or a file that is there. What it does, the other commands do too: this only puts them in order.
//
// --check (and any run without a terminal, such as an agent's) only looks, and says what comes next.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const deployLib = require('../deploy');
const dnswire = require('../dnswire');
const hetzner = require('../hetzner');
const prompt = require('../prompt');
const remotedig = require('../remotedig');
const sites = require('../sites');
const ssh = require('../ssh');
const zones = require('../zones');
const dns = require('./dns');
const server = require('./server');
const siteCmd = require('./site');
const { CODE, ROOT, SERVER_CODE, SERVER_CONFIG, ENV_FILE } = require('../paths');

const HOSTCTL = process.platform === 'win32' ? 'bin\\hostctl' : 'bin/hostctl';
const TEMPLATE = path.join(CODE, 'examples', 'config-repo');
const HETZNER = 'https://console.hetzner.com';

// What only the person can do, somewhere else. Not an error: setup goes on from here the next time.
class Wait extends Error {}

const say = (text = '') => console.log(text ? text.replace(/^/gm, '  ').replace(/^ +$/gm, '') : '');
const inHome = (f) => path.join(os.homedir(), '.ssh', f);
const pub = (key) => fs.readFileSync(`${key}.pub`, 'utf8').trim();

// --- 1. the folder -----------------------------------------------------------

// The files a configuration needs, where they aren't there yet: from examples/config-repo, and server/ from
// the files with that name here. Returns the ones it wrote.
function writeFolder(root) {
  const wrote = [];
  const put = (from, to, mode) => {
    if (fs.existsSync(path.join(root, to))) return;
    fs.mkdirSync(path.dirname(path.join(root, to)), { recursive: true });
    fs.writeFileSync(path.join(root, to), fs.readFileSync(from), { mode });
    wrote.push(to);
  };
  if (root !== CODE) {
    put(path.join(TEMPLATE, 'bin', 'hostctl'), 'bin/hostctl', 0o755);
    for (const f of ['bin/hostctl.cmd', '.gitattributes', '.gitignore', 'CLAUDE.md', 'README.md', '.claude/settings.json']) put(path.join(TEMPLATE, f), f, 0o644);
  }
  for (const f of ['server.yaml', 'authorized_keys', 'authorized_keys.admin', 'known_hosts']) put(path.join(SERVER_CODE, f), `server/${f}`, 0o644);
  for (const d of ['dns', 'sites']) fs.mkdirSync(path.join(root, d), { recursive: true });
  return wrote;
}

// Started as `node sitekeeper/bin/hostctl setup` in a new folder that has sitekeeper as a submodule: writes the
// folder's files and goes on with its own bin/hostctl. Returns false when there is nothing to hand over.
function handOver(args) {
  if (process.env.SITEKEEPER_ROOT) return false;
  const here = process.cwd();
  const modules = path.join(here, '.gitmodules');
  const isOwn = path.join(fs.realpathSync(here), 'sitekeeper') === fs.realpathSync(CODE)
    && fs.existsSync(modules) && /^\s*path\s*=\s*sitekeeper\s*$/m.test(fs.readFileSync(modules, 'utf8'));
  if (!isOwn) return false;
  if (args.includes('--check') && !fs.existsSync(path.join(here, 'bin', 'hostctl'))) {
    console.log('Nothing is set up here yet. In a terminal: node sitekeeper/bin/hostctl setup');
    process.exitCode = 1;
    return true;
  }
  if (!args.includes('--check')) writeFolder(here);
  const r = spawnSync(process.execPath, [path.join(here, 'bin', 'hostctl'), 'setup', ...args], { stdio: 'inherit' });
  if (r.error) throw r.error;
  process.exitCode = r.status ?? 1;
  return true;
}

// --- 2. the token --------------------------------------------------------------

const project = () => server.loadServer().project;
const tokenName = (p) => `HETZNER_TOKEN_${String(p).toUpperCase()}`;
const API_TOKEN = /^[A-Za-z0-9]{20,}$/;

// Puts NAME=value in .env's text: in place of an empty one, otherwise as a new line.
function withToken(text, name, value) {
  const empty = new RegExp(`^\\s*${name}\\s*=\\s*$`, 'm');
  if (empty.test(text)) return text.replace(empty, () => `${name}=${value}`);
  return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${name}=${value}\n`;
}

// null if the token works for reading and writing, otherwise what's wrong with it.
async function tokenProblem(token) {
  if (!API_TOKEN.test(token)) return "that doesn't look like a token: it's one long word of letters and digits.";
  const h = hetzner.client(token);
  try { await h.request('GET', '/servers?per_page=1'); } catch (e) {
    if (e.status === 401) return "Hetzner doesn't know this token. Was all of it copied?";
    throw e;
  }
  return await h.canWrite() === false ? 'this token can only read. Make one with the permission "Read & Write".' : null;
}

// Asks until it has a token that works, and saves it as project p's. optional: Enter alone skips it (null).
// alsoWrong: another check, which returns what's wrong or null.
async function askToken(p, question, { optional = false, alsoWrong = async () => null } = {}) {
  const name = tokenName(p);
  for (;;) {
    const token = await prompt.ask(question, { hidden: true });
    if (!token && optional) return null;
    const problem = await tokenProblem(token) || await alsoWrong(token);
    if (problem) { say(`Not saved: ${problem}`); continue; }
    fs.writeFileSync(ENV_FILE, withToken(fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, 'utf8') : '', name, token), { mode: 0o600 });
    process.env[name] = token;
    say(`The token works. Saved in .env as ${name}.`);
    return name;
  }
}

async function serverToken() {
  say(`hostctl works with your Hetzner account through an API token. In ${HETZNER}:
  1. Sign up or log in, and make a project (or open one that is for this only: the token reaches all of it).
  2. In the project: Security -> API tokens -> Generate API token. Permission: Read & Write.
  3. Copy the token. Hetzner shows it only once.
It goes in the file .env in this folder, which git leaves out. Treat it like a password.\n`);
  await askToken(project(), "  Paste the token (it isn't shown): ");
}

// A token of the server's own project keeps nothing apart.
async function reachesServer(token) {
  const { servers } = await hetzner.client(token).request('GET', '/servers?per_page=50');
  return servers.some((s) => s.id === server.loadServer().id) ? "this token is from the server's own project, so it can delete the server too. Make one in the second project." : null;
}

// The project a new zone goes in: one apart from the server's, if there is a token for it. hostctl uses the
// DNS token most, and a token can delete everything in its project.
async function zoneProject() {
  if (process.env[tokenName('dns')]) return 'dns';
  say(`\nA token can delete everything in its project, the server too. To keep the one for DNS away from the server, make
a second project at Hetzner (nothing goes in it but your domains; it's free) with a Read & Write token of its own.
Or leave it for now: both in one project works just as well, and is easier.\n`);
  return await askToken('dns', "  Paste the second project's token (it isn't shown), or just Enter to use one project: ", { optional: true, alsoWrong: reachesServer }) ? 'dns' : project();
}

// --- 3. the keys -----------------------------------------------------------------

// Makes the key if there is none (never over one that is there), and adds its public half to server/<file>.
function key(file, own, args) {
  fs.mkdirSync(path.dirname(own), { recursive: true, mode: 0o700 });
  if (!fs.existsSync(own)) {
    const r = spawnSync(ssh.sshTool('ssh-keygen'), ['-q', '-t', 'ed25519', '-C', path.basename(own), '-f', own, ...args], { stdio: 'inherit' });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Wait('No key was made. Run setup again to go on from here.');
    say(`Made ${own}`);
  } else say(`${own} is there already, so that one is used`);
  if (!fs.existsSync(`${own}.pub`)) throw new Error(`${own}.pub is missing: make it with ssh-keygen -y -f ${own} > ${own}.pub, then run setup again`);
  const f = path.join(SERVER_CONFIG, file);
  const text = fs.readFileSync(f, 'utf8');
  if (!text.includes(pub(own).split(/\s+/)[1])) fs.writeFileSync(f, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${pub(own)}\n`);
}

async function makeKeys() {
  say('Two keys: hostctl\'s own, which can only publish sites and apps, and yours, which can change the server.\n');
  if (!server.publicKeys('authorized_keys').length) key('authorized_keys', inHome('sitekeeper_deploy'), ['-N', '']);
  if (!server.publicKeys('authorized_keys.admin').length) {
    say('\nChoose a passphrase for your own key (you type it when the server is set up or changed; nothing shows as you type):');
    key('authorized_keys.admin', server.adminKey(server.loadServer()), []);
  }
}

// --- 4. the server ----------------------------------------------------------------

// The settings of server.yaml that Hetzner knows, in its text: only the values change, the comments stay.
function describeServer(text, s, { timezone, backups }) {
  const name = s.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '') || 'server';
  const v6 = s.public_net.ipv6?.ip?.replace(/\/\d+$/, '').replace(/::$/, '::1');
  const set = { name, id: s.id, type: s.server_type.name, location: s.location?.name || s.datacenter?.location?.name, ipv4: s.public_net.ipv4.ip, ipv6: v6, timezone, backups };
  let out = text.replace(/^# server\/bootstrap\.sh\. Replace every value below.*$/m, '# server/bootstrap.sh.');
  for (const [k, v] of Object.entries(set)) {
    // "key: value   # comment": the comment keeps its column where it can.
    out = out.replace(new RegExp(`^${k}:( *)(\\S+)( *)(#.*)?\\n`, 'm'), (line, gap, old, pad, comment) => {
      if (v === undefined || v === null || v === '') return '';
      return comment ? `${k}:${gap}${v}${' '.repeat(Math.max(1, old.length + pad.length - String(v).length))}${comment}\n` : `${k}:${gap}${v}\n`;
    });
  }
  return out.replace(/^(firewall:\n {2}name: *)\S+/m, `$1${name}`);
}

const typeLine = (s) => `${s.name}: ${s.server_type.name}, ${s.location?.name || s.datacenter?.location?.name}, ${s.image?.description || 'no image'}, ${s.public_net.ipv4?.ip || 'no IPv4'}, made ${String(s.created || '').slice(0, 10) || 'unknown'}`;

async function chooseServer() {
  const srv = server.loadServer();
  const h = hetzner.forProject(srv.project);
  const own = server.adminKey(srv);
  for (let asked = false; ;) {
    const { servers } = await h.request('GET', '/servers?per_page=50');
    if (!servers.length) {
      say(asked ? 'Still no server in this project. The token belongs to one project: is the server in that one?' : `There is no server in this project yet. Order one (it costs money every month; Hetzner shows how much before
you buy). In ${HETZNER}, in the project: Servers -> Add server. Choose
  - Type: the smallest shared x86 one is plenty to begin with
  - Location: near your visitors
  - Image: Ubuntu 26.04
  - Networking: public IPv4 and IPv6, both on
  - SSH key: Add SSH key, and paste this whole line:

${fs.existsSync(`${own}.pub`) ? pub(own) : server.publicKeys('authorized_keys.admin')[0]}

Don't skip the key: without it, setup can't get in. Leave volumes, firewalls, backups and cloud config as they are.\n`);
      asked = true;
      await prompt.ask('  Press Enter when the server is running (or Ctrl-C, and run setup again later) ');
      continue;
    }
    say(`\nServers in this project:`);
    servers.forEach((s, i) => say(`  ${i + 1}. ${typeLine(s)}`));
    say(`\nThe server becomes sitekeeper's altogether: it turns off root's login, sets up its own Caddy, Docker and
firewall, and removes packages it doesn't need. So take a new one, with nothing on it that you need.\n`);
    const a = await prompt.ask(`  Which one? (${servers.length === 1 ? '1' : `1-${servers.length}`}, or Enter to look again) `);
    const s = /^\d+$/.test(a) ? servers[Number(a) - 1] : null;
    if (!s) continue;
    if (!s.public_net.ipv4?.ip) { say('That one has no IPv4 address, which many visitors need. Order one with public IPv4.'); continue; }
    if (s.image && s.image.os_flavor && s.image.os_flavor !== 'ubuntu') { say(`That one runs ${s.image.description}. bootstrap needs Ubuntu (tested on 26.04).`); continue; }
    const backups = await prompt.confirm('  Have Hetzner make a daily backup image of it (7 kept, 20% on top of the server\'s price)?');
    const f = path.join(SERVER_CONFIG, 'server.yaml');
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    fs.writeFileSync(f, describeServer(fs.readFileSync(f, 'utf8'), s, { timezone, backups }));
    server.loadServer(); // valid, or it says why
    return say(`Wrote server/server.yaml (time zone ${timezone}; it reboots for updates at 04:30 there, when it has to).`);
  }
}

// --- 6. bootstrap -------------------------------------------------------------------

// true: bootstrapped, and deploy gets in. false: it doesn't get in (yet), or bootstrap.sh didn't reach its end:
// sshd's settings, which lock root out, are its last step. Other trouble is an error.
function bootstrapped() {
  try {
    return ssh.run('[ -x /usr/local/sbin/sitekeeper-site ] && [ -e /etc/ssh/sshd_config.d/01-sitekeeper.conf ] && echo ready || true\n').includes('ready');
  } catch (e) {
    if (/Permission denied/.test(e.message)) return false;
    throw e;
  }
}

async function bootstrap() {
  const srv = server.loadServer();
  const admin = srv.admin_user || 'admin';
  say(`This logs in as root with your own key and installs everything (3 to 10 minutes). It asks for
  - your key's passphrase
  - after a while, a sudo password for ${admin}, your own user on the server. Choose one and keep it: every later change to
    the server's setup asks for it.\n`);
  server.runBootstrap(srv.ipv4, admin, server.adminKey(srv), true);
  if (!bootstrapped()) throw new Error("bootstrap ended, but hostctl's own login doesn't work. Is ~/.ssh/sitekeeper_deploy the key in server/authorized_keys?");
  say('\nThe server is set up, and hostctl gets in with its own key.');
}

// --- 8.-11. the domain and its site ------------------------------------------------

// The site setup is about: none if one is live already; the first static one that isn't; otherwise the first
// zone's own domain, which has no site yet.
function subject() {
  const all = sites.listSites().map((d) => sites.loadSite(d));
  const live = all.find((s) => s.live && s.type !== 'status');
  if (live) return { live: live.domain };
  const site = all.find((s) => s.type === 'static');
  const list = zones.listZones();
  const zone = site ? list.find((z) => site.domain === z || site.domain.endsWith(`.${z}`)) : list[0];
  return { site: site?.domain, zone, domain: site?.domain || zone };
}

async function zoneState() {
  const { live, zone, site } = subject();
  if (live) return `${live} is live`;
  if (site && !zone) return `${site}'s DNS isn't in dns/, so it's run elsewhere`;
  if (!zone) return null;
  const { remote, changes } = await dns.planZone(zone);
  return remote && !changes.length ? `${zone} is at Hetzner as dns/${zone}.yaml has it` : null;
}

async function makeZone() {
  let { zone } = subject();
  if (!zone) {
    say('Which domain is this for? One you own, without www. (No domain yet? Buy one at any registrar first.)\n');
    for (;;) {
      zone = (await prompt.ask('  Domain (like example.com): ')).toLowerCase().replace(/^https?:\/\//, '').replace(/[/.]+$/, '').replace(/^www\./, '');
      if (sites.DOMAIN.test(zone)) break;
      say(`"${zone}" isn't a domain.`);
    }
    const there = await dns.whereIs(zone, [project()]);
    const p = there ? there.project : await zoneProject();
    say('');
    await dns.add(zone, { project: p });
  }
  const planned = await dns.planZone(zone);
  const mail = planned.changes.some((c) => c.mail);
  say(`\nWhat goes to Hetzner's DNS${planned.remote ? '' : ' (the zone is new there, so nothing changes for visitors until you switch nameservers)'}:`);
  for (const c of planned.changes) say(`  ${zones.formatChange(c)}`);
  if (mail) say('[MAIL] marks what email depends on. Check those values.');
  // A zone that is there already may be the one visitors use: then this moves them, before the site is up.
  if (planned.remote) say(`\n${zone} is at Hetzner already. If it uses Hetzner's nameservers, visitors come to the new server as soon as this is
sent, and see no site until setup is through (some minutes, if you go straight on).`);
  say('');
  if (!await prompt.confirm('  Go ahead?', { fallback: !planned.remote })) throw new Wait(`Nothing was sent. Change dns/${zone}.yaml as you want it, then run setup again.`);
  await dns.applyChanges(zone, planned);
}

function siteState() {
  const { live, site } = subject();
  if (live) return `${live} is live`;
  if (!site) return null;
  const on = ssh.run(`[ -e '/etc/caddy/sites/${site}.caddy' ] && echo yes || true\n`).includes('yes');
  const { current } = deployLib.releases(site);
  return on && current !== 'none' ? `${site} is on the server (release ${current}), not on its real address yet` : null;
}

const firstPage = (domain) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${domain}</title>
<body style="font: 18px/1.6 system-ui, sans-serif; max-width: 34em; margin: 15vh auto; padding: 0 1em">
<h1>${domain}</h1>
<p>It works. Put your own site in place of this page.</p>
`;

async function makeSite() {
  const { domain } = subject();
  say(`Now ${domain}'s files: a folder with an index.html, such as the dist folder of a site you built.\n`);
  let dir;
  for (;;) {
    const a = await prompt.ask('  Folder (Enter for a simple first page to begin with): ');
    if (!a) {
      dir = path.join(ROOT, 'public', domain);
      if (!fs.existsSync(path.join(dir, 'index.html'))) {
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'index.html'), firstPage(domain));
        say(`Wrote public/${domain}/index.html`);
      }
      break;
    }
    dir = path.resolve(a.replace(/^(['"])(.*)\1$/, '$2').replace(/^~(?=$|[\\/])/, os.homedir()));
    if (fs.existsSync(path.join(dir, 'index.html'))) break;
    say(`${dir} has no index.html.`);
  }
  if (!fs.existsSync(sites.sitePath(domain))) {
    fs.mkdirSync(path.dirname(sites.sitePath(domain)), { recursive: true });
    fs.writeFileSync(sites.sitePath(domain), sites.template(domain));
    say(`Wrote sites/${domain}/site.yaml`);
  }
  await siteCmd.deploy([domain], { dir });
  siteCmd.install(domain);
}

// The nameservers the registry has for a zone: from here, or from the server where this network answers for
// everyone (see dnswire.js).
async function atRegistry(zone) {
  const d = await dnswire.delegation(zone).catch(() => null);
  return d && ['NOERROR', 'NXDOMAIN'].includes(d.rcode) ? d : remotedig.delegation(zone);
}

const bare = (n) => n.toLowerCase().replace(/\.$/, '');

async function nameserverState() {
  const { live, zone, site } = subject();
  if (live) return `${live} is live`;
  if (!zone) return site ? `${site}'s DNS is run elsewhere` : null;
  const { nameservers, ds } = await atRegistry(zone);
  const want = await assigned(zone);
  return nameservers.length && !ds.length && nameservers.every((n) => want.includes(bare(n))) ? `${zone} uses Hetzner's nameservers` : null;
}

async function assigned(zone) {
  const z = await hetzner.forProject(zones.loadZone(zone).project).getZone(zone);
  return (z?.authoritative_nameservers?.assigned || []).map(bare);
}

async function switchNameservers() {
  const { zone } = subject();
  const { nameservers, ds } = await atRegistry(zone);
  throw new Wait(`Everything on the server is ready. What's left is telling the world that ${zone} is there.
Log in where you bought ${zone} (the registrar), find its nameservers, and replace all of them with these:

  ${(await assigned(zone)).join('\n  ')}

It has now: ${nameservers.map(bare).join(', ') || 'none that the registry shows'}${ds.length ? `
DNSSEC is on for this domain, and Hetzner doesn't sign zones: turn it off at the registrar first, and wait a day
before you switch. Otherwise the domain stops working.` : ''}${nameservers.length ? `
Mail or other services on this domain? dns/${zone}.yaml must have all of its records before you switch. To
compare it with the old nameservers: ${HOSTCTL} dns verify ${zone} (only @ and www should differ).` : ''}

It takes from a few minutes to a day or two before it's seen everywhere. Then run setup again:
  ${HOSTCTL} setup`);
}

// --- the steps --------------------------------------------------------------------

// state(): what is done already, in a few words, or null. act(): does it, or throws Wait with what the person does.
const STEPS = [
  {
    title: 'The programs it uses',
    state() {
      const missing = [['git', ['--version']], [ssh.sshBinary(), ['-V']], [ssh.sshTool('ssh-keygen'), ['-?']], [ssh.sshTool('ssh-keyscan'), ['-?']], ['tar', ['--version']]]
        .filter(([cmd, args]) => spawnSync(cmd, args, { stdio: 'ignore' }).error).map(([cmd]) => cmd);
      if (missing.length) throw new Error(`not found on this machine: ${missing.join(', ')}. Install ${process.platform === 'win32' ? "Git for Windows and Windows' OpenSSH client (Settings -> Optional features)" : 'them (on Ubuntu or Debian: sudo apt install git openssh-client tar)'}, then run setup again`);
      return 'git, ssh and tar are here';
    },
  },
  {
    title: 'Your folder',
    state: () => (['server.yaml', 'authorized_keys', 'authorized_keys.admin', 'known_hosts'].every((f) => fs.existsSync(path.join(SERVER_CONFIG, f))) ? ROOT : null),
    async act() { say(`Wrote ${writeFolder(ROOT).join(', ')}`); },
  },
  {
    title: 'Hetzner API token',
    async state() {
      const p = project();
      if (!process.env[tokenName(p)]) return null;
      try { await hetzner.forProject(p).request('GET', '/servers?per_page=1'); } catch (e) {
        if (e.status !== 401) throw e;
        throw new Error(`Hetzner doesn't accept ${tokenName(p)} in .env. Take that line out of .env, then run setup again to give it a new one`);
      }
      return `${tokenName(p)} works`;
    },
    act: serverToken,
  },
  {
    title: 'SSH keys',
    state: () => (server.publicKeys('authorized_keys').length && server.publicKeys('authorized_keys.admin').length ? 'in server/authorized_keys and server/authorized_keys.admin' : null),
    act: makeKeys,
  },
  {
    title: 'The server',
    state() { const s = server.loadServer(); return server.isExample(s) ? null : `${s.name}, ${s.ipv4}`; },
    act: chooseServer,
  },
  {
    title: 'Its host keys',
    state: () => (server.pinned(server.loadServer().ipv4) ? 'in server/known_hosts' : null),
    act: () => server.trust({ wait: 120 }),
  },
  {
    title: 'Setting up the server',
    state: () => (bootstrapped() ? 'hostctl gets in, and sitekeeper is installed' : null),
    act: bootstrap,
  },
  {
    title: 'Firewall, protection and backups at Hetzner',
    optional: true, // the sites work without it
    async state() {
      const want = server.loadServer();
      const n = server.changesFor(want, await server.current(want)).filter((c) => !server.byHand(c)).length;
      return n ? null : 'as in server/server.yaml';
    },
    async act() {
      const planned = await server.plan();
      say('');
      if (!await prompt.confirm('  Go ahead?')) return say(`Left as it is. Change server/server.yaml as you want it; later: ${HOSTCTL} server plan`);
      await server.applyChanges(planned);
    },
  },
  { title: 'Your domain at Hetzner\'s DNS', state: zoneState, act: makeZone },
  { title: 'The site\'s files', state: siteState, act: makeSite },
  { title: 'The domain\'s nameservers', state: nameserverState, act: switchNameservers },
  {
    title: 'Going live',
    // live: true in its site.yaml isn't enough: https has to answer, with a certificate that is valid.
    async state() {
      const { live } = subject();
      const answers = live && await siteCmd.fetchFrom(server.loadServer().ipv4, live).then(() => true, () => false);
      return answers ? `https://${live}/` : null;
    },
    act: () => { const { live, domain } = subject(); return siteCmd.live(live || domain); },
  },
];

const label = (i) => `[${i + 1}/${STEPS.length}] ${STEPS[i].title}`;

// Only looks. Stops at the first step that isn't done: the ones after it depend on it.
async function check() {
  for (const [i, step] of STEPS.entries()) {
    const done = await step.state();
    console.log(`${done ? 'done ' : 'next '} ${label(i)}${done ? `: ${done}` : ''}`);
    if (done || step.optional) continue;
    for (let j = i + 1; j < STEPS.length; j++) console.log(`later ${label(j)}`);
    console.log(`\nNot finished. To go on, in a terminal${process.platform === 'win32' ? ' (PowerShell, not Git Bash)' : ''}: ${HOSTCTL} setup`);
    process.exitCode = 1;
    return;
  }
  console.log('\nAll set up.');
}

async function guide() {
  console.log('sitekeeper setup: from here to your first site. Stop whenever you like (Ctrl-C); run it again and it goes on\nwhere it was.');
  let did = false;
  for (const [i, step] of STEPS.entries()) {
    const done = await step.state();
    if (done) { console.log(`\n${label(i)}: ${done}`); continue; }
    console.log(`\n${label(i)}\n`);
    did = true;
    await step.act();
    if (!step.optional && !await step.state()) throw new Error(`"${step.title}" isn't finished. Run setup again to go on from here`);
  }
  const { live } = subject();
  console.log(`\nAll set up: https://${live}/`);
  if (!did) return;
  console.log(`
What now
  Change the site          ${HOSTCTL} deploy ${live} --dir <folder>
  Back to the one before   ${HOSTCTL} rollback ${live}
  Is everything all right  ${HOSTCTL} health
  Keep this folder safe    git add -A, git commit -m "My setup", and push it to a private repository. The token (.env)
                           stays out of it. Keep a copy of ~/.ssh/sitekeeper_* as well: they are how you get in.`);
}

module.exports = async function setup(args, opts) {
  if (handOver(opts.check ? ['--check'] : [])) return;
  const own = !!process.env.SITEKEEPER_ROOT;
  if (opts.check || !prompt.interactive()) {
    if (!opts.check) console.log('No terminal here to ask questions in, so this only looks.\n');
    return check();
  }
  if (!own && server.isExample(server.loadServer())) {
    console.log(`This is sitekeeper's own folder. Your setup (domains, keys, the server's address) is best kept in a folder of your
own, with sitekeeper inside it: that way updating is one command, and nothing of yours ends up in its code. The
README's "Set one up" has the lines for that.\n`);
    if (!await prompt.confirm('Set up here all the same?', { fallback: false })) return;
  }
  try {
    await guide();
  } catch (e) {
    if (e instanceof prompt.Stopped) { console.log(`\nStopped. To go on from here: ${HOSTCTL} setup`); process.exitCode = 1; return; }
    if (e instanceof Wait) { say(e.message); return; }
    throw e;
  }
};

Object.assign(module.exports, { describeServer, withToken, tokenProblem, writeFolder, STEPS });
