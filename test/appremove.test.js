'use strict';
// hostctl app remove (what it asks the server, with a stand-in ssh that prints it), and health's word on an
// app the configuration doesn't have. The helper's side is in apprestore.test.js.
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const h = require('../lib/health');

test('hostctl app remove shows the plan, does it only with --yes, and refuses an app in server/apps', { skip: process.platform !== 'linux' && 'the stand-in ssh is a bash script' }, () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-remove-'));
  try {
    fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/bash\ncat\n', { mode: 0o755 });
    const run = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'hostctl'), 'app', 'remove', ...args], { encoding: 'utf8', env: { ...process.env, HOME: bin, PATH: `${bin}:${process.env.PATH}` } });
    const asked = (r) => r.stdout.split('\n').filter((l) => l.startsWith('sudo')).map((l) => l.replace('sudo -n /usr/local/sbin/sitekeeper-app ', ''));
    const dry = run('gone');
    assert.deepStrictEqual(asked(dry), ['remove-plan gone']);
    assert.match(dry.stdout, /Dry run\. Re-run with --yes/);
    assert.deepStrictEqual(asked(run('gone', '--yes')), ['remove-plan gone', 'remove gone']);
    assert.deepStrictEqual(asked(run('gone', '--delete-data', '--yes')), ['remove-plan gone delete-data', 'remove gone delete-data']);
    for (const [name, why] of [['tallykeeper', /still in the configuration/], ['../x', /not an app name/], ['a;b', /not an app name/]]) {
      const r = run(name, '--yes');
      assert.strictEqual(r.status, 1);
      assert.match(r.stderr, why);
      assert.deepStrictEqual(asked(r), []);
    }
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});

test('health names an app on the server that server/apps doesn\'t have', () => {
  const judge = (installed) => h.installedApps(h.serverFacts(installed === null ? '' : `installed\t${installed}\n`), ['tallykeeper']);
  assert.deepStrictEqual(judge('read').map((r) => r.level), ['ok']);
  assert.deepStrictEqual(judge('read tallykeeper').map((r) => r.level), ['ok']);
  const [r, ...more] = judge('read gone tallykeeper');
  assert.strictEqual(r.level, 'warn');
  assert.match(r.text, /app gone is on the server but not in server\/apps/);
  assert.deepStrictEqual(more, []);
  assert.match(judge(null)[0].text, /couldn't be checked/);
});
