'use strict';
// put_keys in server/bootstrap.sh: authorized_keys written as the user it belongs to, never as root. The home
// folder is the user's own, so root following a symlink there would hand over the folder it points to.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const usable = process.platform === 'linux' && process.getuid() === 0 && spawnSync('runuser', ['-u', 'nobody', '--', 'true']).status === 0;
const opts = { skip: !usable && 'needs root and runuser' };
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'bootstrap.sh'), 'utf8');
const fn = src.slice(src.indexOf('put_keys() {'), src.indexOf('\n}\n', src.indexOf('put_keys() {')) + 3);
const uid = () => Number(spawnSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).stdout);

function setup() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-keys-'));
  fs.chmodSync(d, 0o755);
  const home = path.join(d, 'home');
  fs.mkdirSync(home);
  fs.chownSync(home, uid(), uid());
  const run = (input) => spawnSync('bash', ['-c', `set -euo pipefail\ndie() { echo "bootstrap: $*" >&2; exit 1; }\n${fn}put_keys nobody "$1"`, 'x', home], { input, encoding: 'utf8' });
  return { d, home, run };
}

test('put_keys writes the keys, the user\'s own and private, and replaces them the next time', opts, () => {
  assert.ok(fn.startsWith('put_keys() {') && fn.endsWith('}\n'), 'the function is in bootstrap.sh');
  const { home, run } = setup();
  for (const keys of ['key one\nkey two\n', 'key three\n', '']) {
    const r = run(keys);
    assert.strictEqual(r.status, 0, r.stderr);
    const f = path.join(home, '.ssh', 'authorized_keys');
    assert.strictEqual(fs.readFileSync(f, 'utf8'), keys);
    assert.strictEqual(fs.statSync(f).uid, uid());
    assert.strictEqual(fs.statSync(f).mode & 0o777, 0o600);
    assert.strictEqual(fs.statSync(path.join(home, '.ssh')).mode & 0o777, 0o700);
  }
});

test('put_keys follows no symlink with root\'s rights: the folder it points to stays root\'s, and the run stops', opts, () => {
  const { d, home, run } = setup();
  const target = path.join(d, 'cron.d');
  fs.mkdirSync(target, { mode: 0o755 });
  fs.symlinkSync(target, path.join(home, '.ssh'));
  const r = run('key\n');
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /could not write .* as nobody/);
  assert.strictEqual(fs.statSync(target).uid, 0);
  assert.strictEqual(fs.statSync(target).mode & 0o777, 0o755);
  assert.deepStrictEqual(fs.readdirSync(target), []);
});

test('nothing in bootstrap.sh writes to a home folder as root', () => {
  const bad = src.split('\n').filter((l) => !/^\s*#/.test(l) && /\b(install|chown|chmod|cp|mv|rm|ln|tee|mkdir|touch)\b.*\/home\/|>\s*"?\/home\//.test(l));
  assert.deepStrictEqual(bad, []);
});
