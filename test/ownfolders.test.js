'use strict';
// own_folders in server/bootstrap.sh: the sites' folders, deploy's until now, become root's.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const usable = process.platform === 'linux' && process.getuid() === 0;
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'bootstrap.sh'), 'utf8');
const fn = src.slice(src.indexOf('own_folders() {'), src.indexOf('\n}\n', src.indexOf('own_folders() {')) + 3);

test('own_folders takes every folder, no file, and nothing a link points to', { skip: !usable && 'needs root' }, () => {
  assert.ok(fn.startsWith('own_folders() {') && fn.endsWith('}\n'), 'the function is in bootstrap.sh');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-own-'));
  try {
    const sites = path.join(d, 'sites');
    const outside = path.join(d, 'outside');
    const rel = path.join(sites, 'example.com', 'releases', 'r1');
    fs.mkdirSync(path.join(rel, 'sub'), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(rel, 'sub', 'a.js'), 'a');
    fs.symlinkSync('releases/r1', path.join(sites, 'example.com', 'current'));
    fs.symlinkSync(outside, path.join(rel, 'out'));
    spawnSync('chown', ['-R', '12345:12345', sites, outside]);
    fs.chmodSync(path.join(rel, 'sub'), 0o777);
    fs.chmodSync(outside, 0o777);
    for (let i = 0; i < 2; i++) { // the same when bootstrap runs again
      const r = spawnSync('bash', ['-c', `set -euo pipefail\ndie() { echo "$*" >&2; exit 1; }\n${fn}own_folders "$1"`, 'x', sites], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, r.stderr);
      for (const p of [sites, path.join(sites, 'example.com'), path.join(sites, 'example.com', 'releases'), rel, path.join(rel, 'sub')]) {
        assert.strictEqual(fs.statSync(p).uid, 0, p);
        assert.strictEqual(fs.statSync(p).mode & 0o777, 0o755, p);
      }
    }
    assert.strictEqual(fs.statSync(path.join(rel, 'sub', 'a.js')).uid, 12345); // the next release hardlinks it
    assert.strictEqual(fs.statSync(outside).uid, 12345);
    assert.strictEqual(fs.statSync(outside).mode & 0o777, 0o777);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
