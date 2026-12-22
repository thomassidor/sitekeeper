'use strict';
// deploy, rollback, site check and dns verify's questions against a stand-in ssh on PATH, which runs the
// server's commands here with /srv/sites pointed at a temporary folder (and fails, or stops reading, when
// told to). hostctl runs as a process of its own, so its exit code and messages are tested too.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { toPrune } = require('../lib/deploy');

const HOSTCTL = path.join(__dirname, '..', 'bin', 'hostctl');
const skip = process.platform !== 'linux' && 'the stand-in server needs GNU tools';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-deploy-'));
  const [srv, bin, build] = ['srv', 'bin', 'build'].map((d) => { fs.mkdirSync(path.join(root, d)); return path.join(root, d); });
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/bash
cmd="\${@: -1}"
[ "$cmd" = "bash -s" ] && cmd=$(cat)
if [ -n "$FAIL" ] && [[ "$cmd" == *"$FAIL"* ]]; then echo "stand-in failure" >&2; exit 1; fi
bash -c "\${cmd//\\/srv\\/sites/${srv}}"
`, { mode: 0o755 });
  const site = path.join(srv, 'example.com');
  return {
    root, bin, site, build,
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
