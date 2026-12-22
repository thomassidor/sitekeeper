'use strict';
// sitekeeper-app backup-ages and the lines sitekeeper-facts makes of it, on made-up app folders.
// lib/health.js and sitekeeper-status judge them (health.test.js, status.test.js).
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const h = require('../lib/health');

const SBIN = path.join(__dirname, '..', 'server', 'sbin');
const skip = process.platform !== 'linux' && 'not Linux'; // GNU find and stat

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ages-'));
  const helper = path.join(root, 'sitekeeper-app');
  fs.writeFileSync(helper, fs.readFileSync(path.join(SBIN, 'sitekeeper-app'), 'utf8')
    .replace(/^APPS=.*$/m, `APPS=${root}/etc`).replace(/^DATA=.*$/m, `DATA=${root}/srv`), { mode: 0o755 });
  fs.mkdirSync(path.join(root, 'etc'));
  // sudo as deploy has it: -n, then the helper.
  fs.mkdirSync(path.join(root, 'bin'));
  fs.writeFileSync(path.join(root, 'bin', 'sudo'), '#!/bin/bash\n[ "$1" = -n ] && shift && exec "$@"\n', { mode: 0o755 });
  const app = (name, { sqlite = 'app.db', tag = true, db = true, backups = {} } = {}) => {
    const [etc, srv] = [path.join(root, 'etc', name), path.join(root, 'srv', name)];
    fs.mkdirSync(etc, { recursive: true });
    fs.mkdirSync(path.join(srv, 'data'), { recursive: true });
    fs.writeFileSync(path.join(etc, 'compose.yaml'), '');
    fs.writeFileSync(path.join(etc, 'app.yaml'), `name: ${name}\nuid: 10360\n${sqlite ? `sqlite: ${sqlite}   # nightly\n` : ''}`);
    if (tag) { fs.writeFileSync(path.join(etc, '.env'), 'TAG=1.0.0\n'); fs.utimesSync(path.join(etc, '.env'), 5000, 5000); }
    if (sqlite && db) fs.writeFileSync(path.join(srv, 'data', sqlite), 'x');
    for (const [file, when] of Object.entries(backups)) {
      fs.mkdirSync(path.join(srv, 'backups'), { recursive: true });
      if (file.endsWith('/')) fs.mkdirSync(path.join(srv, 'backups', file)); else fs.writeFileSync(path.join(srv, 'backups', file), 'x');
      fs.utimesSync(path.join(srv, 'backups', file), when, when);
    }
  };
  const ages = (...args) => spawnSync('bash', [helper, 'backup-ages', ...args], { encoding: 'utf8' });
  // Only the end of sitekeeper-facts, which asks the helper.
  const script = h.SERVER_SCRIPT.slice(h.SERVER_SCRIPT.indexOf('helper=/usr/local')).replace('/usr/local/sbin/sitekeeper-app', helper);
  const facts = () => {
    const r = spawnSync('bash', ['-s'], { input: `p() { printf '%s\\t%s\\n' "$1" "$2"; }\n${script}p after yes\n`, encoding: 'utf8', env: { PATH: `${root}/bin:${process.env.PATH}` } });
    return h.serverFacts(r.stdout);
  };
  return { root, helper, app, ages, facts, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('backup-ages: the newest backup, or why there is none', { skip }, () => {
  const s = setup();
  try {
    assert.deepStrictEqual([s.ages().status, s.ages().stdout], [0, '']); // no apps
    s.app('kept', { backups: {
      'app-20261201T020000Z.db': 1000, 'app-20261203T020000Z.db': 3000, 'app-20261202T020000Z.db': 2000,
      'other-20261204T020000Z.db': 9000, 'before-restore-20261205T100000Z/': 9999, 'app-note.db': 9999, // none of these is a backup of app.db
    } });
    s.app('gone', { db: false, backups: { 'app-20261201T020000Z.db': 1000 } }); // the database vanished: its backups age
    s.app('nodb', { sqlite: null });
    s.app('missing', { db: false });
    s.app('undeployed', { tag: false, db: false });
    const before = Math.floor(Date.now() / 1000) - 5;
    s.app('young', { backups: { 'before-restore-20261205T100000Z/': 9999 } });
    const r = s.ages();
    assert.strictEqual(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.deepStrictEqual(lines.slice(0, 3), ['gone kept 1000', 'kept kept 3000', 'missing nofile 5000']);
    assert.strictEqual(lines.length, 4, r.stdout);
    const [, made] = /^young none (\d+)$/.exec(lines[3]);
    // 0 where the file system doesn't keep when a file was made; health then says it couldn't check.
    assert.ok(Number(made) === 0 || Number(made) >= before, made);
    assert.notStrictEqual(s.ages('kept').status, 0); // takes no app
  } finally { s.done(); }
});

test('the facts carry them, and a helper that can\'t answer is never "read"', { skip }, () => {
  const s = setup();
  try {
    let f = s.facts();
    assert.deepStrictEqual([f.backups, f.appBackups, f.after], ['read', [], 'yes']);
    s.app('a', { backups: { 'app-20261201T020000Z.db': 1000 } });
    s.app('b', { db: false });
    f = s.facts();
    assert.strictEqual(f.backups, 'read');
    assert.deepStrictEqual(f.appBackups, [{ app: 'a', state: 'kept', when: '1000' }, { app: 'b', state: 'nofile', when: '5000' }]);
    fs.writeFileSync(s.helper, '#!/bin/bash\ncat > /dev/null\nexit 1\n'); // as one from before backup-ages
    f = s.facts();
    assert.deepStrictEqual([f.backups, f.appBackups, f.after], [undefined, [], 'yes']);
  } finally { s.done(); }
});
