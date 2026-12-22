'use strict';
// deploy, rollback, site check and dns verify's questions against a stand-in ssh on PATH, which runs the
// server's commands here with /srv/sites and /srv/uploads pointed at temporary folders (and fails, or stops
// reading, when told to). Run as root, the commands run as another user, as deploy, and only what goes
// through sudo (sitekeeper-site) as root. hostctl runs as a process of its own, so its exit code and
// messages are tested too.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { toPrune } = require('../lib/deploy');

const HOSTCTL = path.join(__dirname, '..', 'bin', 'hostctl');
const HELPER = path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-site');
const isRoot = process.platform === 'linux' && process.getuid() === 0;
const DEPLOY = isRoot ? 12345 : process.getuid?.();
const AS_DEPLOY = isRoot ? `setpriv --reuid=${DEPLOY} --regid=${DEPLOY} --clear-groups --` : '';
const skip = process.platform !== 'linux' && 'the stand-in server needs GNU tools';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-deploy-'));
  fs.chmodSync(root, 0o755);
  const [srv, up, stage, caddy, bin, build] = ['srv', 'up', 'stage', 'caddy', 'bin', 'build'].map((d) => { fs.mkdirSync(path.join(root, d)); return path.join(root, d); });
  fs.chownSync(up, DEPLOY, DEPLOY);
  fs.writeFileSync(path.join(bin, 'sitekeeper-site'), fs.readFileSync(HELPER, 'utf8')
    .replace(/^SITES=.*$/m, `SITES=${srv}`).replace(/^UPLOADS=.*$/m, `UPLOADS=${up}`).replace(/^STAGE=.*$/m, `STAGE=${stage}`)
    .replace(/^CADDY=.*$/m, `CADDY=${caddy}`).replace(/^OWNER=.*$/m, `OWNER=${DEPLOY}`).replace('-user root', `-user ${process.getuid()}`), { mode: 0o755 });
  // BEFORE: what someone else with deploy's key does just before a command that contains BEFORE_CMD.
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/bash
cmd="\${@: -1}"
[ "$cmd" = "bash -s" ] && cmd=$(cat)
if [ -n "$FAIL" ] && [[ "$cmd" == *"$FAIL"* ]]; then echo "stand-in failure" >&2; exit 1; fi
if [ -n "$BEFORE" ] && [[ "$cmd" == *"$BEFORE_CMD"* ]]; then ${AS_DEPLOY} bash -c "$BEFORE"; fi
cmd=\${cmd//\\/srv\\/sites/${srv}}; cmd=\${cmd//\\/srv\\/uploads/${up}}; cmd=\${cmd//\\/usr\\/local\\/sbin/${bin}}; cmd=\${cmd//\\/etc\\/caddy\\/sites/${caddy}}
if [[ "$cmd" == "sudo -n "* ]]; then exec bash -c "\${cmd#sudo -n }"; fi
exec ${AS_DEPLOY} bash -c "$cmd"
`, { mode: 0o755 });
  const site = path.join(srv, 'example.com');
  return {
    root, bin, site, build, up, stage, caddy,
    write: (name, text, mode = 0o644) => { fs.mkdirSync(path.dirname(path.join(build, name)), { recursive: true }); fs.writeFileSync(path.join(build, name), text); fs.chmodSync(path.join(build, name), mode); },
    run: (args, env = {}) => spawnSync(process.execPath, [HOSTCTL, ...args], { encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: root, SITEKEEPER_ROOT: path.join(__dirname, '..', 'examples'), PATH: `${bin}:${process.env.PATH}`, ...env } }),
    releases: () => fs.readdirSync(path.join(site, 'releases')).filter((n) => !n.includes('.manifest')).sort(),
    live: () => fs.readFileSync(path.join(site, 'current', 'index.html'), 'utf8'),
    // Release names count seconds: make the ones there older rather than wait.
    age() {
      const cur = path.basename(fs.readlinkSync(path.join(site, 'current')));
      const older = (n) => n.replace(/^(\d{4})/, (y) => Number(y) - 1);
      for (const n of fs.readdirSync(path.join(site, 'releases')).sort()) fs.renameSync(path.join(site, 'releases', n), path.join(site, 'releases', older(n)));
      fs.unlinkSync(path.join(site, 'current'));
      fs.symlinkSync(`releases/${older(cur)}`, path.join(site, 'current'));
    },
    done: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
const ok = (r) => { assert.strictEqual(r.status, 0, r.stderr); return r.stdout; };

test('a deploy that fails leaves no release behind, and rollback goes to the one before', { skip }, () => {
  const s = setup();
  try {
    s.write('index.html', 'one');
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    s.age();
    s.write('index.html', 'two');
    const failed = s.run(['deploy', 'example.com', '--dir', s.build], { FAIL: 'sha256sum' });
    assert.strictEqual(failed.status, 1);
    assert.match(failed.stderr, /current is unchanged/);
    assert.strictEqual(s.live(), 'one');
    assert.strictEqual(s.releases().length, 1);
    assert.deepStrictEqual(fs.readdirSync(path.join(s.up, 'example.com')), []);

    // One that couldn't even be tidied up (the connection went): never rolled back to, pruned next time.
    const partial = '2001-01-01T00-00-00Z';
    fs.mkdirSync(path.join(s.site, 'releases', partial));
    assert.match(s.run(['rollback', 'example.com']).stderr, /no release before/);
    assert.match(s.run(['rollback', 'example.com', '--to', partial]).stderr, /never finished/);
    assert.match(ok(s.run(['site', 'releases', 'example.com'])), /2001-01-01T00-00-00Z.*never finished/);
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    assert.strictEqual(s.live(), 'two');
    assert.ok(!s.releases().includes(partial));
    ok(s.run(['rollback', 'example.com']));
    assert.strictEqual(s.live(), 'one');
  } finally { s.done(); }
});

test('deploy --dry-run says what a deploy does, and changes nothing', { skip }, () => {
  const s = setup();
  const tree = () => spawnSync('find', [s.root, '-printf', '%P %y %i %n %s %T@ %l\n'], { encoding: 'utf8' }).stdout.split('\n').sort();
  // Only what reads: a dry run that got further would fail here.
  const dry = () => {
    const before = tree();
    const out = ok(s.run(['deploy', 'example.com', '--dir', s.build, '--dry-run'], { FAIL: 'sudo' }));
    assert.deepStrictEqual(tree(), before);
    return out;
  };
  try {
    s.write('index.html', 'one');
    s.write('sub/old.js', 'old');
    let out = dry();
    assert.match(out, /live release none/);
    assert.match(out, /add +index\.html \(3 bytes\)/);
    assert.match(out, /would delete: none/);
    assert.match(out, /Dry run: nothing was changed/);

    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    assert.match(dry(), /Already live\. Nothing to do\./);
    for (const text of ['two', 'three']) {
      s.age();
      s.write('index.html', text);
      ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    }
    s.age();
    fs.mkdirSync(path.join(s.site, 'releases', '2001-01-01T00-00-00Z')); // an upload that never finished
    const before = s.releases();
    assert.strictEqual(before.length, 4);
    s.write('index.html', 'four!');
    s.write('new.js', 'new');
    fs.rmSync(path.join(s.build, 'sub'), { recursive: true });
    out = dry();
    assert.match(out, /2 to upload, 1 to remove, 0 unchanged/);
    assert.match(out, /change index\.html \(5 bytes\)\n +add +new\.js \(3 bytes\)\n +remove sub\/old\.js\n/);
    assert.strictEqual(s.live(), 'three');

    // The deploy itself then deletes the releases the dry run named.
    const named = out.match(/would delete: (.*)/)[1].split(', ');
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    assert.strictEqual(s.live(), 'four!');
    assert.strictEqual(named.length, 2);
    assert.deepStrictEqual(before.filter((r) => !s.releases().includes(r)), named);
  } finally { s.done(); }
});

test('an option deploy doesn\'t have stops it before it reaches the server', { skip }, () => {
  const s = setup();
  try {
    s.write('index.html', 'one');
    const asked = path.join(s.root, 'asked');
    fs.writeFileSync(path.join(s.bin, 'ssh'), `#!/bin/bash\ntouch '${asked}'\n`, { mode: 0o755 });
    const r = s.run(['deploy', 'example.com', '--dir', s.build, '--dryrun']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /^hostctl: deploy has no option --dryrun, so nothing was done\. It takes --dir <value>, --dry-run\.$/m);
    assert.ok(!fs.existsSync(asked));
  } finally { s.done(); }
});

test('prune: uploads that never finished don\'t count among the releases kept', () => {
  const r = (name, complete = true) => ({ name, complete });
  assert.deepStrictEqual(toPrune({ current: '6', list: [r('1'), r('2'), r('3', false), r('4'), r('5', false), r('6'), r('7', false)] }), ['1', '3', '5']);
  assert.deepStrictEqual(toPrune({ current: '5', list: [r('1'), r('2'), r('3'), r('4'), r('5')] }), ['1', '2']);
  assert.deepStrictEqual(toPrune({ current: '1', list: [r('1'), r('2'), r('3'), r('4'), r('5')] }), ['2']); // after a rollback
});

test('files only their owner may read can be read by Caddy, and symlinks are named', { skip }, () => {
  const s = setup();
  try {
    s.write('index.html', 'one');
    s.write('sub/private.js', 'x', 0o600);
    fs.symlinkSync('index.html', path.join(s.build, 'link.html'));
    assert.match(ok(s.run(['deploy', 'example.com', '--dir', s.build])), /not uploaded.*link\.html/);
    assert.strictEqual(fs.statSync(path.join(s.site, 'current', 'sub', 'private.js')).mode & 0o777, 0o644);
    assert.ok(!fs.existsSync(path.join(s.site, 'current', 'link.html')));
  } finally { s.done(); }
});

test('a link in an upload is refused by the helper, and nothing of it goes live', { skip }, () => {
  const s = setup();
  try {
    s.write('index.html', 'one');
    s.write('sub/a.js', 'a');
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    s.age();
    s.write('index.html', 'two');
    const up = `cd ${s.up}/example.com/2*`;
    // Put there after hostctl's own checks: a link to a file, one to a folder, the release itself, a pipe.
    for (const BEFORE of [`${up}; ln -s /etc/hostname key.txt`, `${up}; ln -s /etc sub/etc`, `cd ${s.up}/example.com; r=$(ls); mv $r x; ln -s /etc $r`, `${up}; mkfifo sub/pipe`]) {
      const r = s.run(['deploy', 'example.com', '--dir', s.build], { BEFORE, BEFORE_CMD: 'sitekeeper-site publish' });
      assert.strictEqual(r.status, 1, BEFORE);
      assert.match(r.stderr, /release \S+ is refused: .*no links/, BEFORE);
      assert.strictEqual(s.live(), 'one');
      assert.strictEqual(s.releases().length, 1);
      assert.deepStrictEqual(fs.readdirSync(s.stage), []);
      fs.rmSync(path.join(s.up, 'example.com'), { recursive: true });
      fs.mkdirSync(path.join(s.up, 'example.com'));
      fs.chownSync(path.join(s.up, 'example.com'), DEPLOY, DEPLOY);
    }
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    assert.strictEqual(s.live(), 'two');
  } finally { s.done(); }
});

test('rollback refuses a release with a link in it; a deploy leaves such a link behind', { skip }, () => {
  const s = setup();
  try {
    s.write('index.html', 'one');
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    s.age();
    const [first] = s.releases();
    s.write('index.html', 'two');
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    // As a release from before the folders were root's could have.
    fs.symlinkSync('/etc', path.join(s.site, 'releases', first, 'etc'));
    assert.match(s.run(['rollback', 'example.com']).stderr, /is refused: .*\/etc/);
    assert.strictEqual(s.live(), 'two');
    s.age();
    fs.symlinkSync('/etc', path.join(s.site, 'current', 'etc'));
    fs.lchownSync(path.join(s.site, 'current', 'etc'), DEPLOY, DEPLOY);
    s.write('index.html', 'three');
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    assert.strictEqual(s.live(), 'three');
    assert.ok(!fs.readdirSync(path.join(s.site, 'current')).includes('etc'));
  } finally { s.done(); }
});

test('once a release is live, deploy can\'t add a link to it, point current elsewhere or move the site away', { skip: skip || (!isRoot && 'needs root') }, () => {
  const s = setup();
  try {
    s.write('index.html', 'one');
    s.write('sub/a.js', 'a', 0o666);
    fs.chmodSync(path.join(s.build, 'sub'), 0o777);
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    const asDeploy = (cmd) => spawnSync('bash', ['-c', `cd '${s.site}' && ${AS_DEPLOY} bash -c '${cmd}'`], { encoding: 'utf8' });
    assert.strictEqual(asDeploy('cat current/sub/a.js').stdout, 'a');
    for (const cmd of ['ln -s /etc current/etc', 'ln -s /etc current/sub/etc', 'ln -sfn /etc current', 'rm current/sub/a.js', 'mv releases r', 'mv ../example.com ../x', 'mkdir ../other.example']) {
      assert.notStrictEqual(asDeploy(cmd).status, 0, cmd);
    }
    assert.deepStrictEqual(fs.readdirSync(path.join(s.site, 'current')).sort(), ['index.html', 'sub']);
    assert.strictEqual(s.live(), 'one');
    // A file of someone else's, as a folder swapped for a link while the helper reads it could bring in.
    const rel = path.join(s.up, 'example.com', '2026-01-01T00-00-00Z');
    fs.mkdirSync(rel);
    fs.writeFileSync(path.join(rel, 'index.html'), 'x');
    const r = spawnSync(path.join(s.bin, 'sitekeeper-site'), ['publish', 'example.com', path.basename(rel)], { input: '{}', encoding: 'utf8' });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /is refused: .*\/index\.html/);
    assert.strictEqual(s.live(), 'one');
  } finally { s.done(); }
});

test('sitekeeper-site takes only domains and releases, and never deletes what is live', { skip }, () => {
  const s = setup();
  const helper = (...args) => spawnSync(path.join(s.bin, 'sitekeeper-site'), args, { input: '{}', encoding: 'utf8' });
  try {
    s.write('index.html', 'one');
    ok(s.run(['deploy', 'example.com', '--dir', s.build]));
    const [live] = s.releases();
    for (const bad of ['', '..', '../example.com', 'a/b.com', 'example.com/releases', '-x.com']) assert.match(helper('purge', bad).stderr, /not a domain/, bad);
    for (const bad of ['', '..', `../releases/${live}`, `${live}/sub`, '*']) for (const cmd of ['publish', 'switch', 'prune']) assert.match(helper(cmd, 'example.com', bad).stderr, /not a release/, `${cmd} ${bad}`);
    assert.match(helper('publish', 'example.com', live).stderr, /exists already/);
    assert.match(helper('switch', 'example.com', '2001-01-01T00-00-00Z').stderr, /no release/);
    assert.match(helper('prune', 'example.com', live).stderr, /is the current release/);
    // site remove --files: refused while Caddy serves it.
    fs.writeFileSync(path.join(s.caddy, 'example.com.caddy'), '');
    assert.match(helper('purge', 'example.com').stderr, /still has a Caddy config/);
    assert.strictEqual(s.live(), 'one');
    fs.unlinkSync(path.join(s.caddy, 'example.com.caddy'));
    assert.match(s.run(['site', 'remove', 'example.com', '--files']).stderr, /site\.yaml still exists/);
    fs.renameSync(s.site, s.site.replace('example.com', 'old.example.net'));
    fs.mkdirSync(path.join(s.up, 'old.example.net'));
    fs.chownSync(path.join(s.up, 'old.example.net'), DEPLOY, DEPLOY);
    assert.match(ok(s.run(['site', 'remove', 'old.example.net', '--files'])), /deleted .*old\.example\.net/);
    assert.deepStrictEqual([fs.readdirSync(path.dirname(s.site)), fs.readdirSync(s.up)], [[], ['example.com']]);
  } finally { s.done(); }
});

test('a server without sitekeeper-site is told apart, before anything is uploaded', { skip }, () => {
  const s = setup();
  try {
    s.write('index.html', 'one');
    fs.unlinkSync(path.join(s.bin, 'sitekeeper-site'));
    assert.match(s.run(['deploy', 'example.com', '--dir', s.build]).stderr, /no sitekeeper-site yet: .*bootstrap/);
    assert.deepStrictEqual(fs.readdirSync(s.up), []);
  } finally { s.done(); }
});

test('an upload the server stops early is an error that says why', { skip }, () => {
  const s = setup();
  try {
    s.write('index.html', 'one');
    s.write('big', Buffer.alloc(20e6, 'x'));
    const r = s.run(['deploy', 'example.com', '--dir', s.build], { FAIL: 'tar -xf' });
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /^hostctl: upload failed on the server \(exit 1\): stand-in failure$/m);
    // The same for input that spawnSync writes: ssh gone before it has read it all.
    const { runWithInput } = require('../lib/ssh');
    const path0 = process.env.PATH;
    fs.writeFileSync(path.join(s.bin, 'ssh'), '#!/bin/bash\necho "no route" >&2\nexit 255\n', { mode: 0o755 });
    process.env.PATH = `${s.bin}:${path0}`;
    try { assert.throws(() => runWithInput('cat', 'x'.repeat(5e6), { host: 'x' }), /on the server: no route/); } finally { process.env.PATH = path0; }
  } finally { s.done(); }
});

test('site check --compare: same answers match, no answer never does', { skip }, () => {
  const s = setup();
  const curl = (body) => fs.writeFileSync(path.join(s.bin, 'curl'), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  try {
    // No Cache-Control and no Location: the last line ends in empty columns.
    curl('while [ $# -gt 0 ]; do case "$1" in -o) echo body > "$2"; shift;; -D) echo "HTTP/2 200" > "$2"; shift;; esac; shift; done; printf 200');
    assert.match(ok(s.run(['site', 'check', 'example.com', '--compare', 'live'])), /All paths match/);
    curl('printf 000; exit 7');
    const r = s.run(['site', 'check', 'example.com', '--compare', 'live']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stdout, /new +000 +0 B/);
    assert.match(r.stdout, /1 path\(s\) differ/);
  } finally { s.done(); }
});

test('dig is asked about wildcard names, quoted', { skip }, () => {
  const s = setup();
  const path0 = process.env.PATH;
  try {
    fs.writeFileSync(path.join(s.bin, 'dig'), '#!/bin/bash\nprintf ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\\n;; flags: qr aa; QUERY: 1\\n;; ANSWER SECTION:\\n%s. 60 IN A 203.0.113.10\\n" "${@: -2:1}"\n', { mode: 0o755 });
    process.env.PATH = `${s.bin}:${path0}`;
    const { ask } = require('../lib/remotedig');
    const [r] = ask([{ server: 'ns.example.net', name: '*.example.com', type: 'A' }], 'x');
    assert.deepStrictEqual(r.answer.map((a) => a.name), ['*.example.com.']);
    assert.throws(() => ask([{ server: 'ns.example.net', name: "x'y", type: 'A' }], 'x'), /refusing/);
  } finally { process.env.PATH = path0; s.done(); }
});

test('an option that takes a value needs one, and keeps any = in it', () => {
  const run = (...args) => spawnSync(process.execPath, [HOSTCTL, ...args], { encoding: 'utf8', env: { ...process.env, SITEKEEPER_ROOT: path.join(__dirname, '..', 'examples') } });
  assert.match(run('app', 'deploy', 'tallykeeper', '--tag').stderr, /--tag needs a value/);
  assert.match(run('app', 'deploy', 'tallykeeper', '--tag=').stderr, /--tag needs a value/);
  assert.match(run('deploy', 'example.com', '--dir=/nowhere/a=b').stderr, /\/nowhere\/a=b has no index\.html/);
});
