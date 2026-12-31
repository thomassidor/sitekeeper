'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bundle = require('../lib/bundle');

const SERVER = path.join(__dirname, '..', 'server');
const hasTar = spawnSync('tar', ['--version']).status === 0;
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'sk-bundle-')); }

test('server/ packs small enough for one ssh command, with scripts executable', () => {
  const { files, tar } = bundle.pack(SERVER);
  const names = files.map((f) => f.name);
  for (const n of ['bootstrap.sh', 'sbin/sitekeeper-caddy', 'authorized_keys', 'authorized_keys.admin', 'authorized_keys.bootstrap', 'sbin/sitekeeper-bootstrap', 'server.yaml']) assert.ok(names.includes(n), n);
  assert.ok(!names.includes('known_hosts'), 'the server has no use for its own pinned keys');
  assert.strictEqual(files.find((f) => f.name === 'bootstrap.sh').mode, 0o755);
  assert.strictEqual(files.find((f) => f.name === 'sbin/sitekeeper-caddy').mode, 0o755);
  assert.strictEqual(files.find((f) => f.name === 'authorized_keys').mode, 0o644);
  const cmd = bundle.remoteCommand(tar, 'win32');
  assert.ok(cmd.length < 32000, `command is ${cmd.length} characters`);
  assert.match(cmd, /^set -e; rm -rf sitekeeper-server; mkdir -m 700 sitekeeper-server; echo [A-Za-z0-9+/=]+ \| base64 -d \| tar -xzf - -C sitekeeper-server --no-same-owner; exec sudo bash sitekeeper-server\/bootstrap\.sh$/);
});

test('files with CR line endings are refused', () => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 'bootstrap.sh'), 'echo hi\r\n');
  assert.throws(() => bundle.pack(d), /Windows line endings/);
});

test('an oversized bundle is refused', () => {
  for (const p of ['win32', 'linux', 'darwin']) assert.throws(() => bundle.remoteCommand(Buffer.alloc(bundle.maxB64(p)), p), /over the .*hostctl server bootstrap prints/, p);
  // Only Windows' command line is that short.
  const more = Buffer.alloc(bundle.maxB64('win32'));
  assert.throws(() => bundle.remoteCommand(more, 'win32'), /on Windows/);
  assert.ok(bundle.remoteCommand(more, 'linux'));
});

test('the longest command goes through as one argument', { skip: process.platform !== 'linux' && 'not Linux' }, () => {
  const cmd = bundle.remoteCommand(Buffer.alloc(bundle.maxB64('linux') / 4 * 3, 1), 'linux').replace(/^.*?; echo (\S+) .*$/, 'echo $1 | wc -c');
  const r = spawnSync('bash', ['-c', cmd.padEnd(bundle.maxB64('linux') + 1000)], { encoding: 'utf8' });
  assert.strictEqual(r.stdout?.trim(), String(bundle.maxB64('linux') + 1), String(r.error || r.stderr));
});

test('the bundle unpacks to the same bytes and modes', { skip: !hasTar && 'no tar' }, () => {
  const out = tmp();
  const { files, tar } = bundle.pack(SERVER);
  const tgz = path.join(out, 'b.tgz');
  fs.writeFileSync(tgz, tar);
  const dest = path.join(out, 'x');
  fs.mkdirSync(dest);
  // cwd + relative names: Git Bash's tar reads "C:" as a remote host.
  const r = spawnSync('tar', ['-xzf', 'b.tgz', '-C', 'x'], { cwd: out, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  for (const f of files) {
    assert.ok(fs.readFileSync(path.join(dest, f.name)).equals(bundle.forTransport(f.name, fs.readFileSync(path.join(SERVER, f.name)))), f.name);
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(path.join(dest, f.name)).mode & 0o777, f.mode, f.name);
  }
});

test('the remote command unpacks in bash (sudo stubbed out)', { skip: (!hasTar || !hasBash) && 'no bash or tar' }, () => {
  const home = tmp();
  const { tar } = bundle.pack(SERVER);
  // Swap the final sudo for a check that bootstrap.sh arrived intact and executable.
  // Git Bash can't set a mode on a Windows folder; the server can.
  let cmd = bundle.remoteCommand(tar);
  if (process.platform === 'win32') cmd = cmd.replace('mkdir -m 700', 'mkdir');
  cmd = cmd.replace('exec sudo bash sitekeeper-server/bootstrap.sh', 'test -x sitekeeper-server/sbin/sitekeeper-caddy -o "$OS" = Windows_NT && bash -n sitekeeper-server/bootstrap.sh && echo unpacked');
  // On stdin: Git Bash loses the pipes in a bash -c argument this long (the server's bash doesn't).
  const r = spawnSync('bash', ['-s'], { cwd: home, input: cmd, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /unpacked/);
  assert.ok(fs.existsSync(path.join(home, 'sitekeeper-server', 'authorized_keys.admin')));
});

test('a configuration repo: bootstrap.sh and sbin/ from the code, the rest from the configuration', () => {
  const code = tmp();
  const config = tmp();
  fs.mkdirSync(path.join(code, 'sbin'));
  fs.writeFileSync(path.join(code, 'bootstrap.sh'), 'echo code\n');
  fs.writeFileSync(path.join(code, 'sbin', 'helper'), 'echo helper\n');
  fs.writeFileSync(path.join(code, 'server.yaml'), 'name: template\n');
  fs.mkdirSync(path.join(config, 'apps', 'x'), { recursive: true });
  fs.writeFileSync(path.join(config, 'server.yaml'), 'name: mine\n');
  fs.writeFileSync(path.join(config, 'bootstrap.sh'), 'echo not this one\n');
  fs.writeFileSync(path.join(config, 'apps', 'x', 'app.yaml'), 'name: x\n');
  const { files, tar } = bundle.pack(code, config);
  assert.deepStrictEqual(files.map((f) => f.name), ['apps/x/app.yaml', 'server.yaml', 'bootstrap.sh', 'sbin/helper']);
  const text = require('node:zlib').gunzipSync(tar).toString('latin1');
  assert.match(text, /echo code/);
  assert.match(text, /name: mine/);
  assert.doesNotMatch(text, /template|not this one/);
});

// bash --pretty-print (bash 5.1+) prints the program bash parsed, without comments.
const parsed = (text) => {
  const d = tmp();
  fs.writeFileSync(path.join(d, 's'), text);
  const r = spawnSync('bash', ['--pretty-print', path.join(d, 's')], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n').filter((l) => l.trim()).join('\n') : null;
};
const canParse = hasBash && parsed('x=1\n') !== null;

test('the scripts travel without comments, and bash reads the same program', { skip: !canParse && 'needs bash 5.1+' }, () => {
  for (const n of ['bootstrap.sh', ...fs.readdirSync(path.join(SERVER, 'sbin')).map((f) => `sbin/${f}`)]) {
    const original = fs.readFileSync(path.join(SERVER, n));
    const sent = bundle.forTransport(n, original);
    assert.ok(sent.length < original.length, n);
    assert.ok(sent.toString().startsWith('#!/bin/bash\n'), n);
    assert.strictEqual(parsed(sent), parsed(original), n);
  }
  // The files bootstrap.sh writes keep their first line, which says where to edit them.
  const count = (b) => b.toString().split("\n# Written by sitekeeper's bootstrap.sh").length;
  const original = fs.readFileSync(path.join(SERVER, 'bootstrap.sh'));
  assert.ok(count(original) > 10);
  assert.strictEqual(count(bundle.forTransport('bootstrap.sh', original)), count(original));
});

test('a comment line goes, a # line in a here-document stays', () => {
  const sent = (t) => bundle.forTransport('bootstrap.sh', Buffer.from(t)).toString();
  assert.strictEqual(sent('#!/bin/bash\n# gone\ncat > f <<\'EOF\'\n# kept\nEOF\n  # gone\necho a\n'), '#!/bin/bash\ncat > f <<\'EOF\'\n# kept\nEOF\necho a\n');
  assert.strictEqual(sent('cat <<EOF > f\n# kept\nEOF\nread -r a <<< "$b"\n# gone\n'), 'cat <<EOF > f\n# kept\nEOF\nread -r a <<< "$b"\n');
});

test('indentation goes too, but not in a here-document', () => {
  assert.strictEqual(bundle.forTransport('sbin/x', Buffer.from('#!/bin/bash\nif a; then\n  cat <<EOF\n  text\nEOF\n\tb\nfi\n')).toString(), '#!/bin/bash\nif a; then\ncat <<EOF\n  text\nEOF\nb\nfi\n');
});

test('key files travel without comment lines, and with every key', () => {
  assert.strictEqual(bundle.forTransport('authorized_keys', Buffer.from('# whose\nssh-ed25519 A me # home\n\n#ssh-ed25519 B\nssh-ed25519 C')).toString(), 'ssh-ed25519 A me # home\n\nssh-ed25519 C');
});

test('YAML files travel without comments, but only when they still mean the same', () => {
  const plain = '# a comment\nname: demo   # goes\n  # indented comment\nport: 4360\n';
  assert.strictEqual(bundle.forTransport('apps/demo/app.yaml', Buffer.from(plain)).toString(), 'name: demo\nport: 4360\n');
  // In a block scalar a # line is text: dropping it would change the value, so the file goes as it is.
  const block = 'script: |\n  echo a\n  # kept, it is text\n  echo b\n';
  assert.strictEqual(bundle.forTransport('apps/demo/compose.yaml', Buffer.from(block)).toString(), block);
  // The same after a value; then only the comment lines go.
  assert.strictEqual(bundle.forTransport('apps/demo/compose.yaml', Buffer.from('# gone\na: "b # c"\nd: 1 # stays\n')).toString(), 'a: "b # c"\nd: 1 # stays\n');
  // Other files are untouched.
  assert.strictEqual(bundle.forTransport('duo.txt', Buffer.from('# a\n  b\n')).toString(), '# a\n  b\n');
});
