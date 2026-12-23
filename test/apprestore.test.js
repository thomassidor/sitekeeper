'use strict';
// server/sbin/sitekeeper-app deploy (and the images it removes), rollback, restore, backup and remove, and the turns
// they take, run against temporary folders: a copy of the helper with APPS and DATA pointed there, and a stand-in docker on PATH that records what it was asked.
// Needs root (chown to the app's uid, setpriv) and sqlite3, so it is skipped elsewhere.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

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
    .replace(/^APPS=.*$/m, `APPS=${apps}`).replace(/^DATA=.*$/m, `DATA=${data}`).replace(/^HEALTH_WAIT=.*$/m, 'HEALTH_WAIT=4')
    .replace(/^LISTED=.*$/m, `LISTED=${root}/apps.list`).replace(/^CADDY=.*$/m, `CADDY=${root}/caddy`)
    .replace(/^LOCKS=.*$/m, `LOCKS=${root}/locks`).replace(/^LOCK_WAIT=.*$/m, 'LOCK_WAIT=1');
  fs.writeFileSync(path.join(bin, 'sitekeeper-app'), helper, { mode: 0o755 });
  // compose ps -q gives an id while "running" exists; stop removes it, up makes it; inspect says healthy.
  // Images are lines "<repository> <tag>" in the file images: pull adds one, image rm takes one away,
  // unless it's in the file in-use.
  fs.writeFileSync(path.join(bin, 'docker'), `#!/bin/bash
echo "$*" >> "${root}/docker.log"
case "$*" in
  *" ps -q"*) [ -e "${root}/running" ] && echo abc123 ;;
  *" stop"*|*" down "*) rm -f "${root}/running" ;;
  *" start"*) touch "${root}/running" ;;
  *" up -d"*) [ ! -e "${root}/up-fails" ] || { echo "no space left on device" >&2; exit 1; }; touch "${root}/running"
    # A version named in the file migrates changes the database when it starts.
    if grep -qx "TAG=$(cat "${root}/migrates" 2>/dev/null)" "${apps}/demo/.env"; then sqlite3 "${data}/demo/data/demo.db" "UPDATE t SET v = v || '+migrated'"; fi ;;
  "inspect -f {{.State.Running}}"*) [ -e "${root}/running" ] && echo true || echo false ;;
  inspect*)
    if grep -qx "TAG=$(cat "${root}/bad" 2>/dev/null)" "${apps}/demo/.env"; then echo unhealthy
    # Any other version can't read a database that one has changed.
    elif [ -e "${root}/migrates" ] && ! grep -qx "TAG=$(cat "${root}/migrates")" "${apps}/demo/.env" && sqlite3 "${data}/demo/data/demo.db" 'SELECT v FROM t' | grep -q migrated; then echo unhealthy
    else echo healthy; fi ;;
  *" config --images") [ ! -e "${root}/config-fails" ] || exit 1; if [ -n "$TAG" ]; then echo "example.test/demo:$TAG"; exit; fi; sed 's/^TAG=/example.test\\/demo:/' "${apps}/demo/.env" ;;
  *" pull"*) ! grep -qx TAG=9.9.9 "${apps}/demo/.env.try" || exit 1; sed 's/^TAG=/example.test\\/demo /' "${apps}/demo/.env.try" >> "${root}/images" ;;
  "image ls --format {{.Tag}} "*) awk -v r="\${*: -1}" '$1 == r { print $2 }' "${root}/images" | sort -u ;;
  "image rm "*)
    ref="\${*: -1}"
    if grep -qxF "$ref" "${root}/in-use" 2>/dev/null; then echo "conflict: a container is using it" >&2; exit 1; fi
    grep -vxF "\${ref%:*} \${ref##*:}" "${root}/images" > "${root}/images.new"; mv "${root}/images.new" "${root}/images" ;;
esac
exit 0
`, { mode: 0o755 });
  if (running) fs.writeFileSync(path.join(root, 'running'), '');
  const run = (args, input) => spawnSync('bash', [path.join(bin, 'sitekeeper-app'), ...args], { input, env: { PATH: `${bin}:${process.env.PATH}` } });
  const log = () => (fs.existsSync(path.join(root, 'docker.log')) ? fs.readFileSync(path.join(root, 'docker.log'), 'utf8') : '');
  // The same without waiting for it to end; `patient` waits longer for its turn. ended: { code, out, err }.
  const start = (args, { patient = false, stdin = 'pipe' } = {}) => {
    if (patient) fs.writeFileSync(path.join(bin, 'patient'), helper.replace(/^LOCK_WAIT=.*$/m, 'LOCK_WAIT=20'));
    const p = spawn('bash', [path.join(bin, patient ? 'patient' : 'sitekeeper-app'), ...args], { stdio: [stdin, 'pipe', 'pipe'], env: { PATH: `${bin}:${process.env.PATH}` } });
    let out = ''; let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.ended = new Promise((resolve) => p.on('close', (code) => resolve({ code, out, err })));
    return p;
  };
  return { root, bin, start, data: path.join(data, 'demo'), apps: path.join(apps, 'demo'), run, log, done: () => fs.rmSync(root, { recursive: true, force: true }) };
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

test('secret sets only the names app.yaml lists, and leaves the ones already there', { skip: why }, () => {
  const s = setup({ appYaml: 'secrets: [API_KEY, API_USER,LAST]   # [NODE_OPTIONS]\n' });
  const none = setup();
  const env = (x) => fs.readFileSync(path.join(x.apps, 'secrets.env'), 'utf8');
  try {
    fs.writeFileSync(path.join(s.apps, 'secrets.env'), 'OLD_ONE=stays\nAPI_KEY=before\n');
    for (const k of ['API_KEY', 'API_USER', 'LAST']) {
      const r = s.run(['secret', 'demo', k], 'hush\n');
      assert.strictEqual(r.status, 0, String(r.stderr));
      assert.ok(!String(r.stdout).includes('hush'));
    }
    const want = 'OLD_ONE=stays\nAPI_KEY=hush\nAPI_USER=hush\nLAST=hush\n';
    assert.strictEqual(env(s), want);
    // Not listed, part of a listed name, or already there but no longer listed.
    for (const k of ['NODE_OPTIONS', 'API', 'KEY', 'API_KEY2', 'OLD_ONE']) {
      const r = s.run(['secret', 'demo', k], 'hush\n');
      assert.notStrictEqual(r.status, 0, k);
      assert.match(String(r.stderr), new RegExp(`demo doesn't allow a secret named ${k}: .*run bootstrap`));
    }
    assert.strictEqual(env(s), want);
    // No list, an empty one, and one the server can't read: no name is allowed.
    for (const line of ['', 'secrets: []\n', 'secrets:\n  - API_KEY\n']) {
      fs.writeFileSync(path.join(none.apps, 'app.yaml'), `name: demo\nuid: ${UID}\n${line}`);
      assert.match(String(none.run(['secret', 'demo', 'API_KEY'], 'hush\n').stderr), /doesn't allow a secret named API_KEY/, line);
      assert.strictEqual(env(none), '');
    }
  } finally { s.done(); none.done(); }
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

const tags = (s) => ['.env', '.env.previous'].map((f) => (fs.existsSync(path.join(s.apps, f)) ? fs.readFileSync(path.join(s.apps, f), 'utf8').trim() : null));

test('deploy: the old container still running is not the new one being healthy', { skip: why }, () => {
  const s = setup({ running: true, compose: 'services: {}\n' });
  try {
    fs.writeFileSync(path.join(s.root, 'up-fails'), '');
    const r = s.run(['deploy', 'demo', '2.0.0']);
    assert.notStrictEqual(r.status, 0);
    assert.doesNotMatch(String(r.stdout), /running 2\.0\.0/);
    assert.match(String(r.stderr), /could not start demo:2\.0\.0/);
    assert.deepStrictEqual(tags(s), ['TAG=1.0.0', null]);
  } finally { s.done(); }
});

// The images left on the server, as "<repository>:<tag>".
const images = (s) => [...new Set(fs.readFileSync(path.join(s.root, 'images'), 'utf8').trim().split('\n').map((l) => l.replace(' ', ':')))].sort();
const DEMO = 'services:\n  demo:\n    image: example.test/demo:${TAG}\n';

test('deploy removes the app\'s old images, but not the one rollback goes back to, nor another app\'s', { skip: why }, () => {
  const s = setup({ running: true, compose: DEMO });
  try {
    fs.writeFileSync(path.join(s.root, 'images'), 'example.test/demo 0.8.0\nexample.test/demo 0.9.0\nexample.test/demo 1.0.0\nexample.test/demo <none>\nexample.test/demo-b 0.9.0\nexample.test/other 0.9.0\n');
    const others = ['example.test/demo-b:0.9.0', 'example.test/demo:<none>', 'example.test/other:0.9.0'];
    const r = s.run(['deploy', 'demo', '2.0.0']);
    assert.strictEqual(r.status, 0, String(r.stderr));
    assert.match(String(r.stdout), /running 2\.0\.0 \(healthy\)\n.*removed old images: 0\.8\.0 0\.9\.0\n/);
    assert.deepStrictEqual(images(s), [...others, 'example.test/demo:1.0.0', 'example.test/demo:2.0.0'].sort());
    assert.doesNotMatch(s.log(), /image rm .*(-f|--force)|prune/);
    // The same tag again keeps the way back too.
    assert.strictEqual(s.run(['deploy', 'demo', '2.0.0']).status, 0);
    assert.strictEqual(s.run(['rollback', 'demo']).status, 0);
    assert.deepStrictEqual(tags(s), ['TAG=1.0.0', 'TAG=2.0.0']);
    // After a rollback the one left behind is the way back, and the next deploy takes it.
    assert.deepStrictEqual(images(s), [...others, 'example.test/demo:1.0.0', 'example.test/demo:2.0.0'].sort());
    assert.strictEqual(s.run(['deploy', 'demo', '3.0.0']).status, 0);
    assert.deepStrictEqual(images(s), [...others, 'example.test/demo:1.0.0', 'example.test/demo:3.0.0'].sort());
  } finally { s.done(); }
});

test('a failed deploy removes no image; the next healthy one takes the failed one', { skip: why }, () => {
  const s = setup({ running: true, compose: DEMO });
  try {
    fs.writeFileSync(path.join(s.apps, '.env.previous'), 'TAG=0.9.0\n');
    fs.writeFileSync(path.join(s.root, 'images'), 'example.test/demo 0.8.0\nexample.test/demo 0.9.0\nexample.test/demo 1.0.0\n');
    fs.writeFileSync(path.join(s.root, 'bad'), '2.0.0');
    const r = s.run(['deploy', 'demo', '2.0.0']);
    assert.notStrictEqual(r.status, 0);
    assert.match(String(r.stderr), /back on 1\.0\.0/);
    assert.doesNotMatch(s.log(), /image rm/);
    assert.deepStrictEqual(images(s), ['0.8.0', '0.9.0', '1.0.0', '2.0.0'].map((t) => `example.test/demo:${t}`));
    assert.strictEqual(s.run(['deploy', 'demo', '2.0.1']).status, 0);
    assert.deepStrictEqual(images(s), ['1.0.0', '2.0.1'].map((t) => `example.test/demo:${t}`));
  } finally { s.done(); }
});

test('an app that runs from the same image repository keeps its tags', { skip: why }, () => {
  const s = setup({ running: true, compose: DEMO });
  try {
    const twin = path.join(s.root, 'etc', 'twin');
    fs.mkdirSync(twin);
    fs.writeFileSync(path.join(twin, 'compose.yaml'), DEMO.replace('  demo:', '  twin:'));
    fs.writeFileSync(path.join(twin, '.env'), 'TAG=0.8.0\n');
    fs.writeFileSync(path.join(twin, '.env.previous'), 'TAG=0.7.0\n');
    fs.writeFileSync(path.join(s.root, 'images'), ['0.6.0', '0.7.0', '0.8.0', '0.9.0', '1.0.0'].map((t) => `example.test/demo ${t}\n`).join(''));
    assert.strictEqual(s.run(['deploy', 'demo', '2.0.0']).status, 0);
    assert.deepStrictEqual(images(s), ['0.7.0', '0.8.0', '1.0.0', '2.0.0'].map((t) => `example.test/demo:${t}`));
  } finally { s.done(); }
});

test('a cleanup that fails is said, and the deploy still counts', { skip: why }, () => {
  const s = setup({ running: true, compose: DEMO });
  try {
    fs.writeFileSync(path.join(s.root, 'images'), 'example.test/demo 0.8.0\nexample.test/demo 0.9.0\nexample.test/demo 1.0.0\n');
    fs.writeFileSync(path.join(s.root, 'in-use'), 'example.test/demo:0.8.0\n');
    const r = s.run(['deploy', 'demo', '2.0.0']);
    assert.strictEqual(r.status, 0, String(r.stderr));
    assert.match(String(r.stdout), /could not remove the old image 0\.8\.0\n.*removed old images: 0\.9\.0\n/);
    fs.writeFileSync(path.join(s.root, 'config-fails'), '');
    const q = s.run(['deploy', 'demo', '3.0.0']);
    assert.strictEqual(q.status, 0, String(q.stderr));
    assert.match(String(q.stdout), /could not list its old images/);
    assert.deepStrictEqual(images(s), ['0.8.0', '1.0.0', '2.0.0', '3.0.0'].map((t) => `example.test/demo:${t}`));
  } finally { s.done(); }
});

test('rollback to a version that fails goes back to the one that ran', { skip: why }, () => {
  const s = setup({ running: true, compose: 'services: {}\n' });
  try {
    assert.strictEqual(s.run(['deploy', 'demo', '2.0.0']).status, 0);
    assert.deepStrictEqual(tags(s), ['TAG=2.0.0', 'TAG=1.0.0']);
    fs.writeFileSync(path.join(s.root, 'bad'), '1.0.0');
    const r = s.run(['rollback', 'demo']);
    assert.notStrictEqual(r.status, 0);
    assert.match(String(r.stderr), /1\.0\.0 did not become healthy; back on 2\.0\.0/);
    assert.deepStrictEqual(tags(s), ['TAG=2.0.0', 'TAG=1.0.0']);
    fs.rmSync(path.join(s.root, 'bad'));
    assert.strictEqual(s.run(['rollback', 'demo']).status, 0);
    assert.deepStrictEqual(tags(s), ['TAG=1.0.0', 'TAG=2.0.0']);
  } finally { s.done(); }
});

test('backup --all: one app\'s broken database doesn\'t cost the others their backup; no apps is fine', { skip: why }, () => {
  const s = setup();
  try {
    fs.writeFileSync(path.join(s.data, 'data', 'demo.db'), 'not a database, and long enough to look at'.repeat(50));
    const etc = path.join(s.root, 'etc', 'later'); const data = path.join(s.root, 'srv', 'later', 'data');
    fs.mkdirSync(etc); fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(etc, 'compose.yaml'), '');
    fs.writeFileSync(path.join(etc, 'app.yaml'), `uid: ${UID}\nsqlite: later.db\n`);
    fs.writeFileSync(path.join(data, 'later.db'), makeDb(s.root, 'v'));
    fs.chownSync(data, UID, UID); fs.chownSync(path.join(data, 'later.db'), UID, UID);
    const r = s.run(['backup', '--all']);
    assert.notStrictEqual(r.status, 0); // so the nightly unit fails, and health says so
    assert.match(String(r.stderr), /not backed up: demo$/m);
    assert.strictEqual(fs.readdirSync(path.join(s.root, 'srv', 'later', 'backups')).length, 1);
    fs.rmSync(path.join(s.root, 'etc', 'demo'), { recursive: true }); fs.rmSync(etc, { recursive: true });
    assert.strictEqual(s.run(['backup', '--all']).status, 0);
  } finally { s.done(); }
});

// remove: an app that the last bootstrap run no longer found in server/apps.
function removable(opts) {
  const s = setup({ compose: DEMO, ...opts });
  fs.writeFileSync(path.join(s.root, 'apps.list'), 'other\n');
  fs.writeFileSync(path.join(s.root, 'images'), 'example.test/demo 0.9.0\nexample.test/demo 1.0.0\nexample.test/other 0.9.0\n');
  fs.writeFileSync(path.join(s.apps, 'secrets.env'), 'API_KEY=hush\n');
  fs.writeFileSync(path.join(s.data, 'data', 'demo.db'), makeDb(s.root, 'precious'));
  fs.chownSync(path.join(s.data, 'data', 'demo.db'), UID, UID);
  return s;
}
const backupsOf = (s) => fs.readdirSync(path.join(s.data, 'backups')).filter((n) => n.endsWith('.db'));

test('remove: the app goes, its data stays with a last backup, and the plan says so first', { skip: why }, () => {
  const s = removable({ running: true });
  try {
    fs.mkdirSync(path.join(s.root, 'caddy'));
    fs.writeFileSync(path.join(s.root, 'caddy', 'demo.example.com.caddy'), 'demo.example.com {\n\treverse_proxy 127.0.0.1:4360\n}\n');
    const plan = s.run(['remove-plan', 'demo']);
    assert.strictEqual(plan.status, 0, String(plan.stderr));
    const text = String(plan.stdout);
    for (const line of [/running 1\.0\.0/, /backs up its database a last time/, /deletes its images: 0\.9\.0 1\.0\.0$/m, /secrets set: API_KEY/, /keeps .*data and 0 backup/, /demo\.example\.com still sends visitors/]) assert.match(text, line);
    assert.doesNotMatch(text, /hush|DELETES/);
    assert.doesNotMatch(s.log(), / stop| down|image rm/); // a plan changes nothing
    assert.ok(fs.existsSync(path.join(s.root, 'running')));

    const r = s.run(['remove', 'demo']);
    assert.strictEqual(r.status, 0, String(r.stderr));
    assert.match(String(r.stdout), /backed up to .*\/backups\/demo-\d{8}T\d{6}Z\.db[^]*removed, with its configuration and secrets\n.*data is kept in/);
    assert.ok(!fs.existsSync(s.apps));
    assert.deepStrictEqual(images(s), ['example.test/other:0.9.0']);
    assert.match(s.log(), / stop\n[^]* down --remove-orphans\n[^]*image rm/); // the container before its image
    assert.strictEqual(valueIn(path.join(s.data, 'data', 'demo.db')), 'precious');
    assert.strictEqual(valueIn(path.join(s.data, 'backups', backupsOf(s)[0])), 'precious');

    // Its data can go later, when asked to.
    assert.match(String(s.run(['remove-plan', 'demo', 'delete-data']).stdout), /gone already\n.*DELETES .*1 backup/);
    assert.ok(fs.existsSync(s.data));
    assert.strictEqual(s.run(['remove', 'demo', 'delete-data']).status, 0);
    assert.ok(!fs.existsSync(s.data));
    assert.match(String(s.run(['remove', 'demo']).stderr), /no app demo/);
    // What a removal that was cut short left behind.
    fs.mkdirSync(s.apps);
    fs.writeFileSync(path.join(s.apps, 'secrets.env'), 'API_KEY=hush\n');
    assert.strictEqual(s.run(['remove', 'demo']).status, 0);
    assert.ok(!fs.existsSync(s.apps));
  } finally { s.done(); }
});

test('remove refuses an app that server/apps still has, and anything it doesn\'t know', { skip: why }, () => {
  const s = removable({ running: true });
  try {
    for (const args of [['remove', 'demo', 'data'], ['remove', 'demo', 'delete-data', 'x'], ['remove', '../demo'], ['remove', 'nosuch'], ['removes', 'demo']]) assert.notStrictEqual(s.run(args).status, 0, args.join(' '));
    fs.writeFileSync(path.join(s.root, 'apps.list'), 'demo\nother\n');
    for (const cmd of ['remove', 'remove-plan']) assert.match(String(s.run([cmd, 'demo', 'delete-data']).stderr), /had demo at the last bootstrap run/);
    fs.rmSync(path.join(s.root, 'apps.list'));
    assert.match(String(s.run(['remove', 'demo']).stderr), /no .*apps\.list/);
    assert.strictEqual(s.log(), '');
    assert.ok(fs.existsSync(path.join(s.apps, 'secrets.env')));
  } finally { s.done(); }
});

test('remove stops when the last backup fails, and starts the app again', { skip: why }, () => {
  const s = removable({ running: true });
  try {
    fs.writeFileSync(path.join(s.data, 'data', 'demo.db'), 'not a database, and long enough to look at'.repeat(50));
    const r = s.run(['remove', 'demo']);
    assert.notStrictEqual(r.status, 0);
    assert.match(String(r.stderr), /last backup of demo failed, so nothing was removed/);
    assert.ok(fs.existsSync(path.join(s.root, 'running')));
    assert.ok(fs.existsSync(path.join(s.apps, 'secrets.env')));
    assert.doesNotMatch(s.log(), / down|image rm/);
  } finally { s.done(); }
});

test('remove: an app never deployed, and images another app uses', { skip: why }, () => {
  const s = removable();
  try {
    fs.rmSync(path.join(s.apps, '.env'));
    fs.rmSync(path.join(s.data, 'data', 'demo.db'));
    const twin = path.join(s.root, 'etc', 'twin');
    fs.mkdirSync(twin);
    fs.writeFileSync(path.join(twin, 'compose.yaml'), DEMO.replace('  demo:', '  twin:'));
    fs.writeFileSync(path.join(twin, '.env'), 'TAG=0.9.0\n');
    assert.match(String(s.run(['remove-plan', 'demo']).stdout), /not running[^]*no database yet[^]*images: 1\.0\.0$/m);
    const r = s.run(['remove', 'demo']);
    assert.strictEqual(r.status, 0, String(r.stderr));
    assert.ok(!fs.existsSync(s.apps));
    assert.deepStrictEqual(images(s), ['example.test/demo:0.9.0', 'example.test/other:0.9.0']);
  } finally { s.done(); }
});

// Copies of the database in hidden folders, and waiting until something is so (ten seconds at most).
const copies = (s) => fs.readdirSync(s.data).filter((n) => /^\.(backup|restore)-/.test(n));
async function until(so, what) {
  for (let i = 0; i < 500; i++) { if (so()) return; await new Promise((r) => setTimeout(r, 20)); }
  assert.fail(`never happened: ${what}`);
}
function withDb(opts) {
  const s = setup({ running: true, compose: DEMO, ...opts });
  fs.writeFileSync(path.join(s.data, 'data', 'demo.db'), makeDb(s.root, 'old'));
  fs.chownSync(path.join(s.data, 'data', 'demo.db'), UID, UID);
  return s;
}

test('backup, restore, deploy, rollback and remove of one app take turns', { skip: why }, async () => {
  const s = withDb();
  try {
    fs.writeFileSync(path.join(s.root, 'apps.list'), 'other\n');
    const restore = s.start(['restore', 'demo']); // its database is still on its way
    await until(() => copies(s).length === 1, 'the restore has begun');
    for (const args of [['backup', 'demo'], ['deploy', 'demo', '2.0.0'], ['rollback', 'demo'], ['restore', 'demo'], ['remove', 'demo']]) {
      const r = s.run(args, '');
      assert.notStrictEqual(r.status, 0, args.join(' '));
      assert.match(String(r.stderr), /waiting for another command on demo[^]*still running after 1 seconds; nothing was done/, args.join(' '));
    }
    assert.match(String(s.run(['backup', '--all']).stderr), /not backed up: demo$/m); // so health tells
    assert.strictEqual(s.run(['status', 'demo']).status, 0); // looking needs no turn
    assert.strictEqual(copies(s).length, 1);
    assert.doesNotMatch(s.log(), / stop| pull| up | down /);

    const deploy = s.start(['deploy', 'demo', '2.0.0'], { patient: true });
    await new Promise((r) => setTimeout(r, 300));
    assert.doesNotMatch(s.log(), / pull/);
    restore.stdin.end(makeDb(s.root, 'new'));
    const [a, b] = await Promise.all([restore.ended, deploy.ended]);
    assert.strictEqual(a.code, 0, a.err);
    assert.strictEqual(b.code, 0, b.err);
    assert.match(s.log(), / stop\n[^]* up -d[^]* pull[^]* up -d/); // the whole restore, then the deploy
    assert.strictEqual(valueIn(path.join(s.data, 'data', 'demo.db')), 'new');
    assert.deepStrictEqual(tags(s), ['TAG=2.0.0', 'TAG=1.0.0']);
    assert.strictEqual(s.run(['remove', 'demo']).status, 0); // with a last backup inside its own turn
    assert.strictEqual(backupsOf(s).length, 1);
  } finally { s.done(); }
});

test('a copy of the database left by a command that was killed goes with the next one', { skip: why }, async () => {
  const s = withDb();
  try {
    for (const d of ['.backup-Ab12Cd', '.restore-Ef34Gh', '.other-Ab12Cd']) {
      fs.mkdirSync(path.join(s.data, d));
      fs.writeFileSync(path.join(s.data, d, 'demo.db'), 'x');
    }
    assert.strictEqual(s.run(['backup', 'demo']).status, 0);
    assert.deepStrictEqual(copies(s), []);
    assert.ok(fs.existsSync(path.join(s.data, '.other-Ab12Cd')));

    // kill -9: the program it had started still has the turn, until that ends too. Its input is a fifo, which
    // stays open then (Node closes a pipe).
    const fifo = path.join(s.root, 'fifo');
    spawnSync('mkfifo', [fifo]);
    const writer = fs.openSync(fifo, 'r+');
    const reader = fs.openSync(fifo, 'r');
    const restore = s.start(['restore', 'demo'], { stdin: reader });
    fs.closeSync(reader);
    await until(() => copies(s).length === 1, 'the restore has begun');
    await until(() => fs.existsSync(path.join(s.data, copies(s)[0], 'demo.db')), 'it reads the database');
    restore.kill('SIGKILL');
    await until(() => restore.signalCode, 'it is dead');
    assert.match(String(s.run(['backup', 'demo']).stderr), /still running/);
    assert.strictEqual(copies(s).length, 1);
    fs.closeSync(writer);
    await restore.ended;
    assert.strictEqual(s.run(['backup', 'demo']).status, 0);
    assert.deepStrictEqual(copies(s), []);
    assert.strictEqual(valueIn(path.join(s.data, 'data', 'demo.db')), 'old');
  } finally { s.done(); }
});

test('a backup that is told to stop leaves no copy behind', { skip: why }, async () => {
  const s = withDb();
  try {
    const real = spawnSync('bash', ['-c', 'command -v sqlite3'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(s.bin, 'sqlite3'), `#!/bin/bash\n${real} "$@"; r=$?; sleep 0.5; exit $r\n`, { mode: 0o755 });
    for (const signal of ['SIGTERM', 'SIGHUP']) {
      const backup = s.start(['backup', 'demo']);
      // Once the database is being copied, the helper has set up the cleanup (it makes the folder just before).
      await until(() => copies(s).some((c) => fs.readdirSync(path.join(s.data, c)).length), 'the backup has begun');
      backup.kill(signal);
      await backup.ended;
      assert.deepStrictEqual(copies(s), [], signal);
      assert.deepStrictEqual(backupsOf(s), [], signal);
    }
  } finally { s.done(); }
});

// 2.0.0 is live and has changed the database so that 1.0.0 can't read it; the backup is from just before.
const BEFORE = 'demo-20261221T084221Z.db';
function migrated() {
  const s = setup({ running: true, compose: 'services: {}\n' });
  s.db = path.join(s.data, 'data', 'demo.db');
  fs.writeFileSync(s.db, makeDb(s.root, 'before'));
  fs.chownSync(s.db, UID, UID);
  fs.mkdirSync(path.join(s.data, 'backups'), { mode: 0o700 });
  fs.copyFileSync(s.db, path.join(s.data, 'backups', BEFORE));
  fs.writeFileSync(path.join(s.root, 'migrates'), '2.0.0');
  const r = s.run(['deploy', 'demo', '2.0.0']);
  assert.strictEqual(r.status, 0, String(r.stderr));
  assert.strictEqual(valueIn(s.db), 'before+migrated');
  return s;
}
const asides = (s) => fs.readdirSync(path.join(s.data, 'backups')).filter((n) => n.startsWith('before-restore-'));

test('restore with a tag goes back past a version that changed the database, which deploy and restore alone can\'t', { skip: why }, () => {
  for (const [from, input] of [[BEFORE, () => ''], ['-', (s) => fs.readFileSync(path.join(s.data, 'backups', BEFORE))]]) {
    const s = migrated();
    try {
      // Why the option is there: the old version alone fails on the new database, and a restore alone
      // starts the new one, which changes the backup's database too.
      assert.match(String(s.run(['deploy', 'demo', '1.0.0']).stderr), /back on 2\.0\.0/);
      assert.strictEqual(s.run(['restore', 'demo', BEFORE], '').status, 0);
      assert.strictEqual(valueIn(s.db), 'before+migrated');

      const r = s.run(['restore', 'demo', from, '1.0.0'], input(s));
      assert.strictEqual(r.status, 0, String(r.stderr));
      assert.match(String(r.stdout), /demo is running 1\.0\.0 \(healthy\)/);
      assert.strictEqual(valueIn(s.db), 'before');
      assert.deepStrictEqual(tags(s), ['TAG=1.0.0', 'TAG=2.0.0']);
      assert.strictEqual(valueIn(path.join(s.data, 'backups', BEFORE)), 'before');
      assert.strictEqual(asides(s).length, 1);
      assert.strictEqual(valueIn(path.join(s.data, 'backups', asides(s)[0], 'demo.db')), 'before+migrated');
    } finally { s.done(); }
  }
});

test('restore with a tag that fails puts the database and the version from before back', { skip: why }, () => {
  const s = migrated();
  try {
    fs.writeFileSync(path.join(s.root, 'bad'), '1.0.0');
    fs.rmSync(path.join(s.root, 'migrates')); // so 2.0.0 leaves the database as it finds it
    fs.writeFileSync(`${s.db}-shm`, 'x');
    const r = s.run(['restore', 'demo', BEFORE, '1.0.0'], '');
    assert.notStrictEqual(r.status, 0);
    assert.match(String(r.stderr), /1\.0\.0 did not become healthy with the restored database; back on 2\.0\.0 and the old database/);
    assert.strictEqual(fs.readFileSync(`${s.db}-shm`, 'utf8'), 'x');
    fs.rmSync(`${s.db}-shm`);
    assert.strictEqual(valueIn(s.db), 'before+migrated');
    assert.strictEqual(fs.statSync(s.db).uid, UID);
    assert.deepStrictEqual(tags(s), ['TAG=2.0.0', 'TAG=1.0.0']);
    assert.ok(fs.existsSync(path.join(s.root, 'running')));
    assert.deepStrictEqual(asides(s), []);
    assert.strictEqual(valueIn(path.join(s.data, 'backups', BEFORE)), 'before');
  } finally { s.done(); }
});

test('restore with a tag starts the app also when it was down, and stops nothing for a tag it can\'t get', { skip: why }, () => {
  const s = migrated();
  try {
    fs.rmSync(path.join(s.root, 'running'));
    assert.strictEqual(s.run(['restore', 'demo', BEFORE, '1.0.0'], '').status, 0);
    assert.ok(fs.existsSync(path.join(s.root, 'running')));
    const stops = () => (s.log().match(/ stop/g) || []).length;
    const before = stops();
    for (const [tag, msg] of [['../x', /not an image tag/], ['9.9.9', /could not pull demo:9\.9\.9/]]) {
      const r = s.run(['restore', 'demo', BEFORE, tag], '');
      assert.notStrictEqual(r.status, 0);
      assert.match(String(r.stderr), msg);
    }
    assert.strictEqual(stops(), before);
    assert.deepStrictEqual(tags(s), ['TAG=1.0.0', 'TAG=2.0.0']);
    // Only restore takes a fourth argument.
    assert.match(String(s.run(['deploy', 'demo', '1.0.0', 'x']).stderr), /too many arguments/);
  } finally { s.done(); }
});

test('restore with a tag is also the way out when neither version runs on the database', { skip: why }, () => {
  const s = migrated();
  try {
    // 2.0.0 changed the database and then failed, so deploy went back to 1.0.0, which can't read it.
    fs.writeFileSync(path.join(s.apps, '.env'), 'TAG=1.0.0\n');
    fs.writeFileSync(path.join(s.root, 'bad'), '2.0.0');
    assert.match(String(s.run(['deploy', 'demo', '2.0.0']).stderr), /2\.0\.0 failed, and going back to 1\.0\.0 failed too/);
    fs.rmSync(path.join(s.root, 'running'), { force: true });
    const r = s.run(['restore', 'demo', BEFORE, '1.0.0'], '');
    assert.strictEqual(r.status, 0, String(r.stderr));
    assert.strictEqual(valueIn(s.db), 'before');
    assert.strictEqual(tags(s)[0], 'TAG=1.0.0');
  } finally { s.done(); }
});

test('hostctl app restore passes the tag on, and only with a database', { skip: process.platform !== 'linux' && 'the stand-in ssh is a bash script' }, () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-restore-tag-'));
  try {
    fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/bash\necho "$*" >> "$HOME/asked"\ngrep -a "^sudo" >> "$HOME/asked"\nexit 0\n', { mode: 0o755 });
    const db = path.join(bin, 'x.db');
    fs.writeFileSync(db, 'SQLite format 3\0 and more');
    const run = (...args) => {
      fs.rmSync(path.join(bin, 'asked'), { force: true });
      const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'hostctl'), 'app', 'restore', 'tallykeeper', ...args], { encoding: 'utf8', env: { ...process.env, SITEKEEPER_ROOT: path.join(__dirname, '..', 'examples'), HOME: bin, PATH: `${bin}:${process.env.PATH}` } });
      return { ...r, asked: fs.existsSync(path.join(bin, 'asked')) ? fs.readFileSync(path.join(bin, 'asked'), 'utf8') : '' };
    };
    const backup = 'tallykeeper-20261221T084221Z.db';
    assert.match(run('--backup', backup).asked, /sitekeeper-app restore tallykeeper tallykeeper-20261221T084221Z\.db$/m);
    assert.match(run('--backup', backup, '--tag', '0.9.1').asked, /sitekeeper-app restore tallykeeper tallykeeper-20261221T084221Z\.db 0\.9\.1$/m);
    assert.match(run('--file', db).asked, /sitekeeper-app restore tallykeeper$/m);
    assert.match(run('--file', db, '--tag', '0.9.1').asked, /sitekeeper-app restore tallykeeper - 0\.9\.1$/m);
    for (const [args, msg] of [[['--backup', backup, '--tag', 'a;b'], /--tag <image tag/], [['--files', db, '--tag', '0.9.1'], /--file or --backup/], [['--tag', '0.9.1'], /app restore <app> --file/]]) {
      const r = run(...args);
      assert.strictEqual(r.status, 1);
      assert.match(r.stderr, msg);
      assert.strictEqual(r.asked, '');
    }
  } finally { fs.rmSync(bin, { recursive: true, force: true }); }
});
