'use strict';
// put_sshd in server/bootstrap.sh: a config sshd refuses must not stay in place. sshd would go on running with the
// one it read, and then not start at the next reboot. Run with a stand-in sshd, which refuses a folder where any
// .conf file says "bad".
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const opts = { skip: process.platform === 'win32' && 'needs bash' };
const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'bootstrap.sh'), 'utf8');
const fn = src.slice(src.indexOf('put_sshd() {'), src.indexOf('\n}\n', src.indexOf('put_sshd() {')) + 3);

function setup(old) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-sshd-'));
  const conf = path.join(d, 'conf');
  const file = path.join(conf, '01-sitekeeper.conf');
  fs.mkdirSync(conf);
  if (old !== undefined) fs.writeFileSync(file, old, { mode: 0o640 });
  fs.writeFileSync(path.join(d, 'sshd'), `#!/bin/bash\n[ "$*" = -t ] || exit 9\nif grep -l bad "${conf}"/*.conf >&2; then exit 255; fi\nexit 0\n`, { mode: 0o755 });
  // As in bootstrap.sh: the reload is the next line.
  const run = (text) => spawnSync('bash', ['-c', `set -euo pipefail\ndie() { echo "bootstrap: $*" >&2; exit 1; }\n${fn}put_sshd "$1" <<EOF\n${text}\nEOF\necho reloaded`, 'x', file], { encoding: 'utf8', env: { PATH: `${d}:${process.env.PATH}` } });
  const files = () => Object.fromEntries(fs.readdirSync(conf).sort().map((n) => [n, fs.readFileSync(path.join(conf, n), 'utf8')]));
  return { conf, file, run, files, done: () => fs.rmSync(d, { recursive: true, force: true }) };
}

test('a config sshd takes is put in place, the first time and later', opts, () => {
  assert.ok(fn.startsWith('put_sshd() {') && fn.endsWith('}\n'), 'the function is in bootstrap.sh');
  const s = setup();
  try {
    for (const text of ['one', 'two', 'two']) {
      const r = s.run(text);
      assert.strictEqual(r.status, 0, r.stderr);
      assert.strictEqual(r.stdout, 'reloaded\n');
      assert.deepStrictEqual(s.files(), { '01-sitekeeper.conf': `${text}\n` }); // and nothing left next to it
    }
  } finally { s.done(); }
});

test('one it refuses is taken back out before anything is reloaded: the old one returns as it was', opts, () => {
  for (const old of ['old\n', undefined]) {
    const s = setup(old);
    try {
      // What an earlier run that was cut short left must not come back in its place.
      fs.writeFileSync(`${s.file}.previous`, 'older');
      const r = s.run('bad');
      assert.strictEqual(r.status, 1);
      assert.strictEqual(r.stdout, '');
      assert.match(r.stderr, /what was there before is back, and sshd was not touched/);
      assert.deepStrictEqual(s.files(), old === undefined ? {} : { '01-sitekeeper.conf': old });
      if (old !== undefined) assert.strictEqual(fs.statSync(s.file).mode & 0o777, 0o640);
    } finally { s.done(); }
  }
});

test('when something else is what sshd refuses, it says so', opts, () => {
  const s = setup('old\n');
  try {
    fs.writeFileSync(path.join(s.conf, '50-other.conf'), 'bad\n');
    const r = s.run('new');
    assert.strictEqual(r.status, 1);
    assert.strictEqual(r.stdout, '');
    assert.match(r.stderr, /50-other\.conf[^]*also without this run's change[^]*before the server reboots/);
    assert.deepStrictEqual(s.files(), { '01-sitekeeper.conf': 'old\n', '50-other.conf': 'bad\n' });
  } finally { s.done(); }
});

test('bootstrap.sh writes sshd\'s config only that way, and reloads after it', () => {
  const lines = src.split('\n').filter((l) => !/^\s*#/.test(l));
  assert.deepStrictEqual(lines.filter((l) => l.includes('/etc/ssh')), ['put_sshd /etc/ssh/sshd_config.d/01-sitekeeper.conf <<EOF']);
  const reload = lines.findIndex((l) => /systemctl .*\bssh\b/.test(l));
  assert.strictEqual(lines[reload - 1], 'EOF');
  assert.ok(reload > lines.indexOf('put_sshd /etc/ssh/sshd_config.d/01-sitekeeper.conf <<EOF'));
});
