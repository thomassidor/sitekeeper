'use strict';
// setting, put_key and put_sudoers in server/bootstrap.sh, run with stand-ins for curl, gpg and visudo.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { bootstrapFunction } = require('./bootstrapfunction');

const isRoot = process.platform === 'linux' && process.getuid() === 0;
const PRE = 'set -euo pipefail\ndie() { echo "bootstrap: $*" >&2; exit 1; }\n';

function setup(tools = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-boot-'));
  for (const [name, body] of Object.entries(tools)) fs.writeFileSync(path.join(d, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  const run = (script, ...args) => spawnSync('bash', ['-c', PRE + script, 'x', ...args], { encoding: 'utf8', env: { PATH: `${d}:${process.env.PATH}`, HERE: d } });
  return { d, run, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

test('setting reads a value without its comment, and nothing for one that is not there', { skip: process.platform === 'win32' && 'needs bash and sed' }, () => {
  const s = setup();
  try {
    fs.writeFileSync(path.join(s.d, 'server.yaml'), 'name: web-1   # its name\ntimezone: Europe/Copenhagen\nadmin_user: 1x\nfirewall:\n  name: other\n');
    const get = (key, pattern) => { const r = s.run(`${bootstrapFunction('setting')}setting "$1" "$2"`, key, pattern); assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };
    assert.strictEqual(get('name', '[a-z0-9-]*'), 'web-1\n');
    assert.strictEqual(get('timezone', '[A-Za-z0-9_+/-]*'), 'Europe/Copenhagen\n');
    assert.strictEqual(get('admin_user', '[a-z_][a-z0-9_-]*'), '');
    assert.strictEqual(get('duo_user', '[A-Za-z0-9._@-]*'), '');
  } finally { s.done(); }
});

test('put_key puts a signing key in place only when it is the pinned one', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const s = setup({
    curl: '[ "$2" = https://example.com/key ] || exit 22; echo AAAA',
    gpg: 'case "$1" in --dearmor) cat > "$4";; --show-keys) echo "fpr:::::::::$(cat "$3"):";; esac',
  });
  try {
    const ring = path.join(s.d, 'ring.gpg');
    const put = (url, fpr) => s.run(`${bootstrapFunction('has_key')}${bootstrapFunction('put_key')}put_key Example "$1" "$2" "$3"; echo after`, url, ring, fpr);
    const wrong = put('https://example.com/key', 'BBBB');
    assert.strictEqual(wrong.status, 1);
    assert.match(wrong.stderr, /Example's signing key isn't BBBB/);
    assert.notStrictEqual(put('https://example.com/none', 'AAAA').status, 0);
    assert.ok(!fs.existsSync(ring));
    const right = put('https://example.com/key', 'AAAA');
    assert.strictEqual(right.stdout, 'after\n', right.stderr);
    assert.strictEqual(fs.statSync(ring).mode & 0o777, 0o644);
    assert.ok(!fs.existsSync(`${ring}.new`));
  } finally { s.done(); }
});

test('put_sudoers keeps the file there was when visudo refuses the new one', { skip: !isRoot && 'needs root' }, () => {
  const s = setup({ visudo: '! grep -q bad "$2"' });
  try {
    const fn = bootstrapFunction('put_sudoers').replaceAll('/etc/sudoers.d', s.d);
    const put = (text) => s.run(`${fn}put_sudoers deploy <<'EOF'\n${text}\nEOF\necho after`);
    const file = path.join(s.d, 'deploy');
    assert.strictEqual(put('good').stdout, 'after\n');
    assert.strictEqual(fs.statSync(file).mode & 0o777, 0o440);
    assert.ok(!fs.existsSync(`${file}.new`));
    const r = put('bad');
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /sudoers file did not validate/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), 'good\n');
  } finally { s.done(); }
});

test('no pipe in bootstrap.sh ends in something that stops reading early', () => {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'server', 'bootstrap.sh'), 'utf8').split('\n');
  assert.deepStrictEqual(lines.filter((l) => !/^\s*#/.test(l) && /(?<!\|)\|\s*(head\b|grep\s+-\w*[qm])/.test(l)), []);
});
