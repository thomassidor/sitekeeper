'use strict';
// server/sbin/sitekeeper-bootstrap, run locally with its paths moved into a temp folder and login_duo
// stubbed: nothing is unpacked or run unless Duo says yes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const bundle = require('../lib/bundle');
const { fingerprint } = require('../lib/commands/server');

const SCRIPT = path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-bootstrap');
const usable = process.platform !== 'win32' && process.getuid?.() === 0 && spawnSync('flock', ['--version']).status === 0;

// A copy of the script with /etc, /root, /run and /var/log in `d`, login_duo in `d/bin`.
function setup({ duo = 'yes', conf = true } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-duo-'));
  for (const sub of ['etc', 'root', 'run', 'log', 'bin']) fs.mkdirSync(path.join(d, sub));
  if (conf) fs.writeFileSync(path.join(d, 'etc', 'duo.conf'), '[duo]\nikey = DIXXXXXXXXXXXXXXXXXX\nskey = x\n');
  fs.writeFileSync(path.join(d, 'etc', 'duo.user'), 'someone\n');
  // The stub records its arguments and exits 0 (approved) or 1, like login_duo.
  fs.writeFileSync(path.join(d, 'bin', 'login_duo'), `#!/bin/bash\necho "$@" > ${d}/duo-args\n[ "${duo}" = yes ] && exec "\${@:5}"\nexit 1\n`, { mode: 0o755 });
  const src = fs.readFileSync(SCRIPT, 'utf8')
    .replace('/etc/sitekeeper/duo.conf', `${d}/etc/duo.conf`)
    .replace('/etc/sitekeeper/duo.user', `${d}/etc/duo.user`)
    .replace('/root/sitekeeper-bootstrap', `${d}/root/sb`)
    .replace('/var/log/sitekeeper-bootstrap.log', `${d}/log/sb.log`)
    .replace('/run/sitekeeper-bootstrap.lock', `${d}/run/sb.lock`);
  fs.writeFileSync(path.join(d, 'script'), src, { mode: 0o755 });
  return d;
}

function server(files) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-duo-src-'));
  for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(d, n), body);
  return bundle.pack(d).tar;
}

const run = (d, input, args = []) => spawnSync('bash', [path.join(d, 'script'), ...args], { input, encoding: 'utf8', env: { ...process.env, PATH: `${d}/bin:${process.env.PATH}` } });

test('the fingerprint is the start of the bundle\'s sha256', () => {
  assert.match(fingerprint(Buffer.from('x')), /^[0-9a-f]{16}$/);
  assert.strictEqual(fingerprint(Buffer.from('x')), '2d711642b726b044');
});

test('approved: shows the fingerprint, puts it in the push and runs bootstrap.sh', { skip: !usable && 'needs root and flock' }, () => {
  const d = setup();
  const tar = server({ 'bootstrap.sh': 'echo "bootstrap ran"; exit 3\n' });
  const r = run(d, tar);
  const fp = fingerprint(tar);
  assert.strictEqual(r.status, 3, r.stderr);
  assert.match(r.stdout, new RegExp(`Run ${fp} .*Duo Mobile`));
  assert.match(r.stdout, /bootstrap ran/);
  assert.match(fs.readFileSync(path.join(d, 'duo-args'), 'utf8'), new RegExp(`^-c ${d}/etc/duo.conf -f someone /bin/echo sitekeeper bootstrap run ${fp} approved`));
  const log = fs.readFileSync(path.join(d, 'log', 'sb.log'), 'utf8');
  assert.match(log, new RegExp(`${fp}: approved`));
  assert.match(log, new RegExp(`${fp}: bootstrap.sh exit 3`));
});

test('denied: nothing is unpacked or run', { skip: !usable && 'needs root and flock' }, () => {
  const d = setup({ duo: 'no' });
  const r = run(d, server({ 'bootstrap.sh': 'touch /tmp/should-not-exist-sk\n' }));
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /not approved in Duo/);
  assert.ok(!fs.existsSync(path.join(d, 'root', 'sb', 'server')));
});

test('refused before asking Duo: no Duo keys or user, arguments, empty stdin, a run already waiting', { skip: !usable && 'needs root and flock' }, () => {
  const tar = server({ 'bootstrap.sh': 'true\n' });
  let d = setup({ conf: false });
  assert.match(run(d, tar).stderr, /Duo isn't set up/);
  d = setup();
  fs.writeFileSync(path.join(d, 'etc', 'duo.user'), 'a b; c\n');
  assert.match(run(d, tar).stderr, /no Duo user/);
  d = setup();
  assert.match(run(d, tar, ['x']).stderr, /takes no arguments/);
  assert.match(run(d, Buffer.alloc(0)).stderr, /nothing on stdin/);
  const held = spawnSync('flock', ['-o', `${d}/run/sb.lock`, 'bash', `${d}/script`], { input: tar, encoding: 'utf8', env: { ...process.env, PATH: `${d}/bin:${process.env.PATH}` } });
  assert.match(held.stderr, /another run/);
  assert.ok(!fs.existsSync(path.join(d, 'duo-args')));
});

test('bootstrap.sh reads saved Duo keys without dying when there are none yet (first run)', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'bootstrap.sh'), 'utf8');
  const def = src.split('\n').find((l) => l.trim().startsWith('duo_get()'));
  assert.ok(def, 'duo_get is in bootstrap.sh');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-duoget-'));
  const script = (conf) => `set -euo pipefail\nDUO_CONF=${conf}\n${def}\nK="$(duo_get skey)"\necho "got:$K"\n`;
  let r = spawnSync('bash', ['-c', script(path.join(d, 'missing.conf'))], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout, 'got:\n');
  fs.writeFileSync(path.join(d, 'duo.conf'), '[duo]\nikey = DIX\nskey = abc\n');
  r = spawnSync('bash', ['-c', script(path.join(d, 'duo.conf'))], { encoding: 'utf8' });
  assert.strictEqual(r.stdout, 'got:abc\n');
});
