'use strict';
// Copies of the apps' backups elsewhere: nas/fetch-backups.sh against server/sbin/sitekeeper-app offsite, both with their
// folders in a temporary one, and app restore's way back for the files. The stand-in ssh does what sshd
// does with an offsite key: it runs the command bootstrap.sh puts in authorized_keys, in sh, with a stand-in sudo.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { src } = require('./bootstrapfunction');
const h = require('../lib/health');

const why = process.platform !== 'linux' ? 'not Linux'
  : process.getuid() !== 0 ? 'needs root'
  : ['sqlite3', 'ssh-keygen', 'setpriv'].some((t) => spawnSync('which', [t]).status !== 0) ? 'no sqlite3, ssh-keygen or setpriv'
  : false;
const opts = { skip: why };
const UID = 10360;
const HOST_KEY = `AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`;
const FORCED = /command="([^"]+)"/.exec(src.split('\n').find((l) => l.includes('authorized_keys.offsite" | sed')))[1];

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-offsite-'));
  fs.chmodSync(root, 0o755); // the app's user has to get through
  const p = (...a) => path.join(root, ...a);
  for (const d of ['etc', 'srv', 'bin', 'offsite', 'conf', 'copies', 'run']) fs.mkdirSync(p(d));
  const helper = p('sitekeeper-app');
  fs.writeFileSync(helper, fs.readFileSync(path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-app'), 'utf8')
    .replace(/^APPS=.*$/m, `APPS=${p('etc')}`).replace(/^DATA=.*$/m, `DATA=${p('srv')}`)
    .replace(/^OFFSITE=.*$/m, `OFFSITE=${p('offsite')}`).replace(/^LOCKS=.*$/m, `LOCKS=${p('run')}`), { mode: 0o755 });
  const script = p('fetch.sh');
  fs.writeFileSync(script, fs.readFileSync(path.join(__dirname, '..', 'nas', 'fetch-backups.sh'), 'utf8').replace(/^CONF_DIR=.*$/m, `CONF_DIR=${p('conf')}`));
  const bin = (name, text) => fs.writeFileSync(p('bin', name), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  bin('sudo', `[ "$1" = -n ] && shift; shift; SUDO_USER=offsite exec bash ${helper} "$@"`);
  // Without the type of the pinned host key, DSM's ssh asks for another one and refuses the server.
  bin('ssh', `case " $* " in *' HostKeyAlgorithms=ssh-ed25519 '*) ;; *) exit 255 ;; esac\nwhile [ "$1" != offsite@192.0.2.1 ]; do shift; done; shift\n[ ! -e ${p('down')} ] || exit 255\nif [ -e ${p('evil')} ] && [ "$1" = list ]; then cat ${p('evil')}; exit; fi\n`
    + `if [ -e ${p('cut')} ] && [ "$1" = "$(cat ${p('cut')})" ]; then head -c 100 /dev/zero; exit 1; fi\nSSH_ORIGINAL_COMMAND="$*" exec sh -c '${FORCED}'`);
  bin('date', `[ "$1" != +%Y-%m-%d ] || { cat ${p('today')}; exit; }\nexec ${spawnSync('which', ['date'], { encoding: 'utf8' }).stdout.trim()} "$@"`);
  bin('docker', 'exit 0');
  const env = { ...process.env, PATH: `${p('bin')}:${process.env.PATH}` };
  delete env.SUDO_USER;
  const run = (cmd, args, more = {}) => { const r = spawnSync(cmd, args, { env: { ...env, ...more.env }, input: more.input, encoding: more.encoding ?? 'utf8' }); return { status: r.status, out: r.stdout, err: String(r.stderr) }; };
  const app = (name, files = '') => {
    fs.mkdirSync(p('etc', name)); fs.mkdirSync(p('srv', name, 'data'), { recursive: true });
    fs.writeFileSync(p('etc', name, 'compose.yaml'), '');
    fs.writeFileSync(p('etc', name, 'app.yaml'), `name: ${name}\nuid: ${UID}\nsqlite: ${name}.db   # nightly\n${files}`);
    run('sqlite3', [p('srv', name, 'data', `${name}.db`), `CREATE TABLE t(v); INSERT INTO t VALUES('${name}');`]);
    run('chown', ['-R', `${UID}:${UID}`, p('srv', name, 'data')]);
  };
  const backup = (name) => { const r = run('bash', [helper, 'backup', name]); assert.strictEqual(r.status, 0, r.err); };
  return { p, helper, run, app, backup,
    on: (day) => fs.writeFileSync(p('today'), day), flag: (f, text = '') => fs.writeFileSync(p(f), text), unflag: (f) => fs.rmSync(p(f)),
    fetch: (...a) => run('sh', [script, ...a]), ages: () => run('bash', [helper, 'backup-ages']).out,
    offsite: (cmd) => run('sh', ['-c', FORCED], { env: { SSH_ORIGINAL_COMMAND: cmd } }),
    init: (...keep) => { const r = run('sh', [script, 'setup', p('copies'), '192.0.2.1', 'ssh-ed25519', HOST_KEY, ...keep]); assert.strictEqual(r.status, 0, r.err); return r.out; },
    days: (name) => fs.readdirSync(p('copies', name)).sort(), done: () => fs.rmSync(root, { recursive: true, force: true }) };
}
const files = 'backup_files: [photos, keys.json, later]   # and these\n';

test('every night: fetched, checked, told to the server, and what comes back is what was there', opts, () => {
  const s = setup();
  try {
    s.app('plain'); s.app('shelf', files); s.app('empty');
    fs.mkdirSync(s.p('srv/shelf/data/photos'));
    fs.writeFileSync(s.p('srv/shelf/data/photos/a b.jpg'), 'picture');
    fs.writeFileSync(s.p('srv/shelf/data/keys.json'), 'key');
    fs.writeFileSync(s.p('srv/shelf/data/other'), 'not named');
    s.run('chown', ['-R', `${UID}:${UID}`, s.p('srv/shelf/data')]);
    assert.match(s.ages(), /^empty uncopied \d+$/m);
    s.backup('plain'); s.backup('shelf');
    const key = s.init();
    assert.match(key, /^ssh-ed25519 \S+ fetch-backups$/m);
    assert.strictEqual(s.init(), key); // the same key when it is set up again
    s.on('2026-12-23');
    const r = s.fetch();
    assert.strictEqual(r.status, 0, r.err);
    assert.match(r.out, /plain: fetched plain-\S+\.db \(\d+ bytes\)\nshelf: fetched \S+ \(\d+ bytes, and its files\)/);
    const [db] = fs.readdirSync(s.p('srv/plain/backups'));
    assert.deepStrictEqual(fs.readdirSync(s.p('copies/plain/2026-12-23')).sort(), ['SHA256SUMS', db]);
    assert.strictEqual(s.run('sqlite3', [s.p('copies/plain/2026-12-23', db), 'SELECT v FROM t']).out, 'plain\n');
    assert.deepStrictEqual(s.run('tar', ['-tf', s.p('copies/shelf/2026-12-23/files.tar')]).out.split('\n'), ['photos/', 'photos/a b.jpg', 'keys.json', '']);
    // The time told is the backup's, not that of the fetching.
    const when = Math.floor(fs.statSync(s.p('srv/plain/backups', db)).mtimeMs / 1000);
    assert.match(s.ages(), new RegExp(`^plain copied ${when}$`, 'm'));
    assert.match(s.ages(), /^empty uncopied \d+$/m);
    assert.match(s.fetch().out, /plain: \S+ is here already/);
    assert.match(s.fetch('check').out, /^2 copies, all as they were fetched/);
    // Back to the app.
    fs.writeFileSync(s.p('srv/shelf/data/keys.json'), 'broken');
    const tar = fs.readFileSync(s.p('copies/shelf/2026-12-23/files.tar'));
    const back = s.run('bash', [s.helper, 'restore-files', 'shelf'], { input: tar });
    assert.strictEqual(back.status, 0, back.err);
    assert.strictEqual(fs.readFileSync(s.p('srv/shelf/data/keys.json'), 'utf8'), 'key');
    assert.strictEqual(fs.statSync(s.p('srv/shelf/data/photos/a b.jpg')).uid, UID);
    assert.strictEqual(fs.readFileSync(s.p('srv/shelf/data/other'), 'utf8'), 'not named');
    const [aside] = fs.readdirSync(s.p('srv/shelf/backups')).filter((n) => n.startsWith('files-before-restore-'));
    assert.strictEqual(fs.readFileSync(s.p('srv/shelf/backups', aside, 'keys.json'), 'utf8'), 'broken');
    // One that was changed here is found.
    fs.appendFileSync(s.p('copies/plain/2026-12-23', db), 'x');
    assert.match(s.fetch('check').err, /damaged: plain\/2026-12-23/);
  } finally { s.done(); }
});

test('what doesn\'t arrive whole never counts, and one app\'s trouble isn\'t another\'s', opts, () => {
  const s = setup();
  try {
    s.app('a'); s.app('b', files);
    fs.writeFileSync(s.p('srv/b/data/keys.json'), 'key', { mode: 0o644 });
    s.backup('a'); s.backup('b'); s.init(); s.on('2026-12-23');
    s.flag('cut', 'get');
    let r = s.fetch();
    assert.strictEqual(r.status, 1);
    assert.match(r.err, /not fetched: a b/);
    assert.doesNotMatch(s.ages(), / copied /);
    s.flag('cut', 'files');
    r = s.fetch();
    assert.match(r.err, /not fetched: b\n/);
    assert.match(s.ages(), /^a copied [\s\S]*^b uncopied/m);
    s.unflag('cut'); s.flag('down');
    assert.match(s.fetch().err, /gave no list/);
    s.unflag('down');
    assert.strictEqual(s.fetch().status, 0);
    assert.deepStrictEqual(s.days('b'), ['2026-12-23']); // nothing half left
    // Names from the server never lead out of the folder.
    s.flag('evil', `../../x/a-20261223T010000Z.db 5 ${'0'.repeat(64)} db\n`);
    assert.match(s.fetch().err, /an odd line/);
    // A volume that isn't there: nothing is written where it would be.
    s.unflag('evil'); fs.rmSync(s.p('copies/.sitekeeper-backups'));
    assert.match(s.fetch().err, /isn't there/);
  } finally { s.done(); }
});

test('14 days and the first of 12 months are kept, and nothing goes when nothing comes', opts, () => {
  const s = setup();
  try {
    s.app('a'); s.backup('a'); s.init();
    // A copy every day for fifteen months, and the next one fetched.
    const all = [];
    for (let d = Date.UTC(2025, 8, 20); d < Date.UTC(2026, 11, 23); d += 86400000) all.push(new Date(d).toISOString().slice(0, 10));
    for (const d of all) fs.mkdirSync(s.p('copies/a', d), { recursive: true });
    s.flag('down'); s.on('2026-12-23');
    assert.strictEqual(s.fetch().status, 1);
    assert.strictEqual(s.days('a').length, all.length);
    s.unflag('down');
    assert.strictEqual(s.fetch().status, 0);
    const days = s.days('a');
    assert.deepStrictEqual(days.slice(-14), [...all.slice(-13), '2026-12-23']);
    assert.deepStrictEqual(days.slice(0, -14), ['01', '02', '03', '04', '05', '06', '07', '08', '09', '10', '11', '12'].map((m) => `2026-${m}-01`));
  } finally { s.done(); }
});

test('setup can say how many days and months are kept', opts, () => {
  const s = setup();
  try {
    s.app('a'); s.backup('a');
    assert.match(s.init(), /newest 14 copies, and the first of each month for 12 months/);
    assert.match(s.init('3', '2'), /newest 3 copies, and the first of each month for 2 months/);
    assert.match(s.init(), /newest 3 copies/); // set up again without them: as it was
    for (const odd of [['0', '2'], ['3'], ['3', '-1'], ['x', '2'], ['3', '2', '1']]) assert.notStrictEqual(s.fetch('setup', s.p('copies'), '192.0.2.1', 'ssh-ed25519', HOST_KEY, ...odd).status, 0, odd.join());
    for (let d = Date.UTC(2026, 8, 1); d < Date.UTC(2026, 11, 23); d += 86400000) fs.mkdirSync(s.p('copies/a', new Date(d).toISOString().slice(0, 10)), { recursive: true });
    s.on('2026-12-23');
    assert.strictEqual(s.fetch().status, 0);
    assert.deepStrictEqual(s.days('a'), ['2026-11-01', '2026-12-01', '2026-12-21', '2026-12-22', '2026-12-23']);
  } finally { s.done(); }
});

test('the offsite key can fetch backups and nothing else, and nobody else can', opts, () => {
  const s = setup();
  try {
    s.app('a'); s.app('b', files); s.backup('a');
    const [db] = fs.readdirSync(s.p('srv/a/backups'));
    assert.strictEqual(s.offsite(`get a/${db}`).status, 0);
    for (const cmd of ['', 'deploy a 1', 'get a/../data/a.db', `get a/${db}x`, `get ../srv/a/${db}`, 'get /etc/passwd', `done a/a-20200101T000000Z.db`, 'files a', 'files b', `list; touch ${s.p('ran')}`, `get $(touch ${s.p('ran')})`, `get a/${db} more`]) {
      assert.notStrictEqual(s.offsite(cmd).status, 0, cmd);
    }
    assert.ok(!fs.existsSync(s.p('ran')));
    // deploy has the same helper through sudo.
    for (const SUDO_USER of ['deploy', '']) assert.match(s.run('bash', [s.helper, 'offsite', 'list'], { env: { SUDO_USER } }).err, /only for the offsite user/);
    // A link the app put in place of a file is fetched as a link, never what it points to.
    fs.symlinkSync('/etc', s.p('srv/b/data/photos'));
    fs.writeFileSync(s.p('b.tar'), s.run('sh', ['-c', FORCED], { env: { SSH_ORIGINAL_COMMAND: 'files b' }, encoding: 'buffer' }).out);
    assert.strictEqual(s.run('tar', ['-tf', s.p('b.tar')]).out, 'photos\n');
    // And a restore takes only plain files and folders, by the names in backup_files.
    const restore = (input) => s.run('bash', [s.helper, 'restore-files', 'b'], { input }).err;
    assert.match(restore(fs.readFileSync(s.p('b.tar'))), /more than files and folders/);
    fs.writeFileSync(s.p('b.db'), 'x');
    const tar = (name) => spawnSync('tar', ['-C', s.p(), '-cf', '-', name]).stdout;
    assert.match(restore(tar('b.db')), /holds b\.db/);
    assert.match(restore(tar('b.db').subarray(0, 700)), /not a whole tar/);
    assert.deepStrictEqual(fs.readdirSync(s.p('srv/b/data')).sort(), ['b.db', 'photos']);
  } finally { s.done(); }
});

test('health: a copy may be 36 hours old', () => {
  const now = 1796990000;
  const about = (state, hours) => h.serverInside({ ...h.serverFacts(`now\t${now}\nbackups\tread\nappbackup\tdemo ${state} ${now - hours * 3600}`) }).filter((r) => r.text.includes('demo')).map((r) => `${r.level} ${r.text}`);
  assert.deepStrictEqual(about('copied', 35), ["ok app demo's newest copy outside the server is 35 hours old"]);
  assert.deepStrictEqual(about('copied', 37), ["warn app demo's newest copy outside the server is 37 hours old"]);
  assert.deepStrictEqual(about('uncopied', 1), ['ok app demo has no copy outside the server yet']);
  assert.deepStrictEqual(about('uncopied', 37), ['warn app demo has no copy outside the server']);
});
