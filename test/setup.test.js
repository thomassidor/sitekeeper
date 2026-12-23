'use strict';
// hostctl setup: its parts, and the whole of it from an empty folder to a live site against stand-ins for
// Hetzner, DNS and the server (firstsetup/drive.py types the answers in a real terminal; firstsetup/vm.sh does
// the same with a real Ubuntu machine).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const YAML = require('yaml');
const { describeServer, withToken, writeFolder } = require('../lib/commands/setup');
const { COMMANDS } = require('../lib/args');
const { setup, skip } = require('./standinserver');

const REPO = path.join(__dirname, '..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sk-setup-'));

test("server.yaml takes a server's facts from Hetzner, and keeps its comments", () => {
  const text = fs.readFileSync(path.join(REPO, 'server', 'server.yaml'), 'utf8');
  const s = { id: 4711, name: 'My Server.example', server_type: { name: 'cx33' }, location: { name: 'fsn1' }, public_net: { ipv4: { ip: '198.51.100.7' }, ipv6: { ip: '2001:db8:7::/64' } } };
  const out = describeServer(text, s, { timezone: 'Europe/Copenhagen', backups: false });
  const doc = YAML.parse(out);
  assert.deepStrictEqual([doc.name, doc.id, doc.type, doc.location, doc.ipv4, doc.ipv6, doc.timezone, doc.backups, doc.firewall.name, doc.project, doc.protection],
    ['my-server-example', 4711, 'cx33', 'fsn1', '198.51.100.7', '2001:db8:7::1', 'Europe/Copenhagen', false, 'my-server-example', 'sites', true]);
  assert.strictEqual((out.match(/#/g) || []).length, (text.match(/#/g) || []).length);
  assert.doesNotMatch(out, /203\.0\.113|Replace every value/);
  // Without IPv6 the line goes: a wrong address would end up in DNS.
  const v4 = describeServer(text, { ...s, public_net: { ipv4: { ip: '198.51.100.7' }, ipv6: null } }, { timezone: 'UTC', backups: true });
  assert.strictEqual(YAML.parse(v4).ipv6, undefined);
});

test('a token goes into .env in place of an empty one or on a line of its own, and leaves the rest alone', () => {
  assert.strictEqual(withToken('', 'HETZNER_TOKEN_SITES', 'x'), 'HETZNER_TOKEN_SITES=x\n');
  assert.strictEqual(withToken('A=1', 'HETZNER_TOKEN_SITES', 'x'), 'A=1\nHETZNER_TOKEN_SITES=x\n');
  assert.strictEqual(withToken('# mine\nHETZNER_TOKEN_SITES=\nB=2\n', 'HETZNER_TOKEN_SITES', 'x$&'), '# mine\nHETZNER_TOKEN_SITES=x$&\nB=2\n');
});

test('the folder gets the files it lacks, and none of those it has is touched', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'CLAUDE.md'), 'mine\n');
  const wrote = writeFolder(d);
  assert.ok(wrote.includes('bin/hostctl') && wrote.includes('.gitignore') && wrote.includes('server/server.yaml'), wrote.join());
  assert.ok(!wrote.includes('CLAUDE.md'));
  assert.strictEqual(fs.readFileSync(path.join(d, 'CLAUDE.md'), 'utf8'), 'mine\n');
  assert.match(fs.readFileSync(path.join(d, '.gitignore'), 'utf8'), /^\.env$/m);
  if (process.platform !== 'win32') assert.ok(fs.statSync(path.join(d, 'bin', 'hostctl')).mode & 0o100, 'executable');
  assert.ok(wrote.includes('README.md') && wrote.includes('.claude/settings.json'), wrote.join());
  assert.deepStrictEqual(writeFolder(d), []);
});

test("the agent's permissions name commands that exist, and let none that changes anything run unasked", () => {
  const { allow, ask, deny } = JSON.parse(fs.readFileSync(path.join(REPO, 'examples', 'config-repo', '.claude', 'settings.json'), 'utf8')).permissions;
  const commands = (rules) => rules.map((r) => /^Bash\(bin\/hostctl (.+?)(?::\*)?\)$/.exec(r)?.[1]).filter(Boolean);
  const nameOf = (c) => Object.keys(COMMANDS).find((n) => c === n || c.startsWith(`${n} `));
  for (const c of commands([...allow, ...ask, ...deny])) assert.ok(c === 'help' || nameOf(c), c);
  const looks = ['setup', 'check', 'doctor', 'health', 'whois', 'dns lookup', 'dns delegation', 'dns plan', 'dns verify', 'server status', 'server plan',
    'site config', 'site check', 'site releases', 'app check', 'app status'];
  for (const c of commands(allow).filter((x) => x !== 'help')) assert.ok(looks.includes(nameOf(c)), `${c} is allowed`);
  assert.ok(allow.includes('Bash(bin/hostctl setup --check)') && !allow.some((r) => /setup(?! --check\))/.test(r)), 'setup only looks');
  assert.ok(deny.includes('Read(./.env)'));
});

test('hostctl can be run after a clone', () => {
  const r = spawnSync('git', ['ls-files', '-s', 'bin/hostctl', 'examples/config-repo/bin/hostctl'], { cwd: REPO, encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout) return; // not a git checkout
  for (const l of r.stdout.trim().split('\n')) assert.match(l, /^100755 /);
});

test('check says what is not filled in yet', () => {
  const r = spawnSync(process.execPath, [path.join(REPO, 'bin', 'hostctl'), 'check'], { encoding: 'utf8', env: { ...process.env, SITEKEEPER_ROOT: REPO } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /still describes the example's server[\s\S]*no key for deploy[\s\S]*hostctl setup/);
});

const python = spawnSync('python3', ['--version']).status === 0;
test('from an empty folder to a live site', { skip: skip || (!python && 'needs python3'), timeout: 180000 }, () => {
  const s = setup();
  try {
    const [folder, home] = ['mine', 'home'].map((n) => { fs.mkdirSync(path.join(s.root, n)); return path.join(s.root, n); });
    // The code as it is here, committed or not, as a repository to take the submodule from.
    const code = path.join(s.root, 'code');
    fs.cpSync(REPO, code, { recursive: true, filter: (f) => !['node_modules', '.git', '.env'].includes(path.basename(f)) });
    for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'x']]) assert.strictEqual(spawnSync('git', args, { cwd: code }).status, 0);
    fs.writeFileSync(path.join(s.bin, 'ssh-keyscan'), '#!/bin/bash\n[ "$1" = "-?" ] || echo "${@: -1} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJ1cN0rXo5m0lJm5rN3m4Xf0yq0r3J0m0l1m2n3o4p5q"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(s.bin, 'sitekeeper-caddy'), `#!/bin/bash\n[ "$1" = install ] && cat > "${s.caddy}/$2.caddy"\n`, { mode: 0o755 });
    const r = spawnSync('python3', [path.join(__dirname, 'firstsetup', 'drive.py'), folder, '--ip', '198.51.100.7', '--code', code, '--slow', '20'], {
      encoding: 'utf8', timeout: 170000,
      env: { ...process.env, HOME: home, PATH: `${s.bin}:${process.env.PATH}`, SITEKEEPER_ROOT: '', NEW: path.join(s.root, 'bootstrapped'), FIRSTSETUP_STATE: path.join(s.root, 'state.json'), FIRSTSETUP_HTTPS: 'pretend', NODE_OPTIONS: `--require ${path.join(__dirname, 'firstsetup', 'standin.js')}` },
    });
    assert.strictEqual(r.status, 0, `${r.stdout.slice(-4000)}\n${r.stderr}`);
  } finally { s.done(); }
});
