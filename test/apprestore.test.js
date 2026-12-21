'use strict';
// server/sbin/sitekeeper-app restore and backup, run against temporary folders: a copy of the helper
// with APPS and DATA pointed there, and a stand-in docker on PATH that records what it was asked.
// Needs root (chown to the app's uid, setpriv) and sqlite3, so it is skipped elsewhere.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-app');
const UID = 10360;
const why = process.platform !== 'linux' ? 'not Linux'
  : process.getuid() !== 0 ? 'needs root'
  : spawnSync('sqlite3', ['-version']).status !== 0 ? 'no sqlite3'
  : false;

function setup({ running = false, appYaml = '', compose = 'env_file: [secrets.env]\n' } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-restore-'));
  const apps = path.join(root, 'etc'); const data = path.join(root, 'srv'); const bin = path.join(root, 'bin');
  fs.mkdirSync(path.join(apps, 'demo'), { recursive: true });
  fs.mkdirSync(path.join(data, 'demo', 'data'), { recursive: true });
  fs.mkdirSync(bin);
  fs.chmodSync(root, 0o755);
  fs.chownSync(path.join(data, 'demo', 'data'), UID, UID);
  fs.writeFileSync(path.join(apps, 'demo', 'app.yaml'), `name: demo\nport: 4360\nuid: ${UID}\nsqlite: demo.db\n${appYaml}`);
  fs.writeFileSync(path.join(apps, 'demo', 'compose.yaml'), compose);
  fs.writeFileSync(path.join(apps, 'demo', '.env'), 'TAG=1.0.0\n');
  fs.writeFileSync(path.join(apps, 'demo', 'secrets.env'), '');
  const helper = fs.readFileSync(HELPER, 'utf8')
    .replace(/^APPS=.*$/m, `APPS=${apps}`).replace(/^DATA=.*$/m, `DATA=${data}`).replace(/^HEALTH_WAIT=.*$/m, 'HEALTH_WAIT=4');
  fs.writeFileSync(path.join(bin, 'sitekeeper-app'), helper, { mode: 0o755 });
  // compose ps -q gives an id while "running" exists; stop removes it, up makes it; inspect says healthy.
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/bash
echo "$*" >> "${root}/docker.log"
case "$*" in
  *" ps -q"*) [ -e "${root}/running" ] && echo abc123 ;;
  *" stop"*) rm -f "${root}/running" ;;
  *" up -d"*) touch "${root}/running" ;;
  "inspect -f {{.State.Running}}"*) [ -e "${root}/running" ] && echo true || echo false ;;
  inspect*) echo healthy ;;
  *" pull"*) ;;
esac
exit 0
`, { mode: 0o755 });
  if (running) fs.writeFileSync(path.join(root, 'running'), '');
  const run = (args, input) => spawnSync('bash', [path.join(bin, 'sitekeeper-app'), ...args], { input, env: { PATH: `${bin}:${process.env.PATH}` } });
  const log = () => (fs.existsSync(path.join(root, 'docker.log')) ? fs.readFileSync(path.join(root, 'docker.log'), 'utf8') : '');
  return { root, data: path.join(data, 'demo'), apps: path.join(apps, 'demo'), run, log, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

function makeDb(dir, value, wal = false) {
  const f = path.join(dir, `db-${value}.db`);
  const r = spawnSync('sqlite3', [f, `${wal ? 'PRAGMA journal_mode=WAL;' : ''}CREATE TABLE t(v TEXT); INSERT INTO t VALUES('${value}');`], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return fs.readFileSync(f);
}
const valueIn = (f) => spawnSync('sqlite3', [f, 'SELECT v FROM t;'], { encoding: 'utf8' }).stdout.trim();

test('restore puts a checked database in place, owned by the app, and keeps the old one aside', { skip: why }, () => {
  const s = setup({ running: true });
  try {
    fs.writeFileSync(path.join(s.data, 'data', 'demo.db'), makeDb(s.root, 'old'));
    fs.writeFileSync(path.join(s.data, 'data', 'demo.db-wal'), '');
    const r = s.run(['restore', 'demo'], makeDb(s.root, 'new', true));
    assert.strictEqual(r.status, 0, String(r.stderr));
    const db = path.join(s.data, 'data', 'demo.db');
    assert.strictEqual(valueIn(db), 'new');
    const st = fs.statSync(db);
    assert.strictEqual(st.uid, UID);
    assert.strictEqual(st.mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(`${db}-wal`));
    const aside = fs.readdirSync(path.join(s.data, 'backups')).filter((n) => n.startsWith('before-restore-'));
    assert.strictEqual(aside.length, 1);
    assert.deepStrictEqual(fs.readdirSync(path.join(s.data, 'backups', aside[0])).sort(), ['demo.db', 'demo.db-wal']);
    assert.strictEqual(valueIn(path.join(s.data, 'backups', aside[0], 'demo.db')), 'old');
    assert.match(s.log(), / stop/);
    assert.match(s.log(), / up -d/); // started again, since it was running
    assert.deepStrictEqual(fs.readdirSync(s.data).filter((n) => n.startsWith('.restore-')), []);
  } finally { s.done(); }
});

test('restore leaves a stopped app stopped and needs nothing aside the first time', { skip: why }, () => {
  const s = setup();
  try {
    const r = s.run(['restore', 'demo'], makeDb(s.root, 'first'));
    assert.strictEqual(r.status, 0, String(r.stderr));
    assert.strictEqual(valueIn(path.join(s.data, 'data', 'demo.db')), 'first');
    assert.ok(!fs.existsSync(path.join(s.data, 'backups')));
    assert.doesNotMatch(s.log(), / up -d| stop/);
  } finally { s.done(); }
});

test('restore refuses what is not a sound SQLite database, and changes nothing', { skip: why }, () => {
  const s = setup({ running: true });
  try {
    fs.writeFileSync(path.join(s.data, 'data', 'demo.db'), makeDb(s.root, 'old'));
    const broken = makeDb(s.root, 'x'); broken.fill(0x55, 2000);
    for (const [input, msg] of [['', /no database/], ['hello, not sqlite at all\n', /not a SQLite/], [broken, /integrity_check/]]) {
      const r = s.run(['restore', 'demo'], input);
      assert.notStrictEqual(r.status, 0);
      assert.match(String(r.stderr), msg);
    }
    assert.strictEqual(valueIn(path.join(s.data, 'data', 'demo.db')), 'old');
    assert.doesNotMatch(s.log(), / stop/);
    assert.deepStrictEqual(fs.readdirSync(s.data).filter((n) => n.startsWith('.restore-')), []);
    assert.notStrictEqual(s.run(['restore', 'demo', 'extra'], '').status, 0);
  } finally { s.done(); }
});

test('backup keeps keep_backups copies', { skip: why }, () => {
  const s = setup({ appYaml: 'keep_backups: 2\n' });
  try {
    fs.writeFileSync(path.join(s.data, 'data', 'demo.db'), makeDb(s.root, 'v'));
    fs.chownSync(path.join(s.data, 'data', 'demo.db'), UID, UID);
    fs.mkdirSync(path.join(s.data, 'backups'), { mode: 0o700 });
    for (const t of ['20260101T000000Z', '20260102T000000Z', '20260103T000000Z']) {
      const f = path.join(s.data, 'backups', `demo-${t}.db`);
      fs.writeFileSync(f, 'x');
      fs.utimesSync(f, new Date(t.replace(/(\d{4})(\d\d)(\d\d)T.*/, '$1-$2-$3')), new Date(t.replace(/(\d{4})(\d\d)(\d\d)T.*/, '$1-$2-$3')));
    }
    const r = s.run(['backup', 'demo']);
    assert.strictEqual(r.status, 0, String(r.stderr));
    const kept = fs.readdirSync(path.join(s.data, 'backups')).filter((n) => n.endsWith('.db'));
    assert.strictEqual(kept.length, 2);
    assert.ok(kept.includes('demo-20260103T000000Z.db'));
    fs.writeFileSync(path.join(s.apps, 'app.yaml'), `name: demo\nport: 4360\nuid: ${UID}\nsqlite: demo.db\nkeep_backups: 0\n`);
    assert.match(String(s.run(['backup', 'demo']).stderr), /keep_backups/);
  } finally { s.done(); }
});

test('deploy needs secrets only when compose.yaml reads secrets.env', { skip: why }, () => {
  const withSecrets = setup();
  const without = setup({ compose: 'services: {}\n' });
  try {
    assert.match(String(withSecrets.run(['deploy', 'demo', '1.0.1']).stderr), /no secrets yet/);
    const r = without.run(['deploy', 'demo', '1.0.1']);
    assert.strictEqual(r.status, 0, String(r.stderr));
    assert.match(String(r.stdout), /running 1\.0\.1/);
  } finally { withSecrets.done(); without.done(); }
});

test('restore from one of the app\'s own backups: the backup stays, the current database goes aside', { skip: why }, () => {
  const s = setup({ running: true });
  try {
    fs.writeFileSync(path.join(s.data, 'data', 'demo.db'), makeDb(s.root, 'migrated'));
    fs.mkdirSync(path.join(s.data, 'backups'), { mode: 0o700 });
    const name = 'demo-20261221T084221Z.db';
    fs.writeFileSync(path.join(s.data, 'backups', name), makeDb(s.root, 'before'));
    const st = s.run(['status', 'demo']);
    assert.match(String(st.stdout), /1 kept, newest first:\n +demo-20261221T084221Z\.db/);
    const r = s.run(['restore', 'demo', name], '');
    assert.strictEqual(r.status, 0, String(r.stderr));
    assert.strictEqual(valueIn(path.join(s.data, 'data', 'demo.db')), 'before');
    assert.strictEqual(valueIn(path.join(s.data, 'backups', name)), 'before');
    const aside = fs.readdirSync(path.join(s.data, 'backups')).find((n) => n.startsWith('before-restore-'));
    assert.strictEqual(valueIn(path.join(s.data, 'backups', aside, 'demo.db')), 'migrated');
    assert.match(s.log(), / up -d/);
    for (const bad of ['../data/demo.db', 'demo.db', 'demo-20990101T000000Z.db']) {
      const b = s.run(['restore', 'demo', bad], '');
      assert.notStrictEqual(b.status, 0, bad);
      assert.match(String(b.stderr), /backup/);
    }
    assert.strictEqual(valueIn(path.join(s.data, 'data', 'demo.db')), 'before');
  } finally { s.done(); }
});
