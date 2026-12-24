'use strict';
// server/sbin/sitekeeper-status: the JSON a dashboard polls, judged as serverInside in lib/health.js
// judges the same facts. These run its `json` (no root needed) on made-up facts.
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const h = require('../lib/health');

const STATUS = path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-status');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
const skip = (!hasBash || process.platform === 'win32') && 'needs bash';

const SECONDS = 1796990000;
const base = {
  name: 'example-web', now: SECONDS, expected: h.UNITS.join(' '), disk: 7, disksize: 38, inodes: 3, memory: 87, memsize: 3820,
  up: 86400, load: '0.08 0.03 0.01', cpus: 2, swap: '0 0', procs: 120, conns: 4, kernel: '7.0.0-15-generic', os: 'Ubuntu 26.04 LTS',
  cpustat: '1000 0 500 8000 100 0 50 50', net: 'eth0 100000 50000', diskio: '4096 8192', ntp: 'yes', upgraded: SECONDS - 8 * 3600, pending: '1;1', links: 'read0', current: 'read0', backups: 'read',
};
const facts = (change = {}, units = {}, failed = [], apps = {}) => [
  ...Object.entries({ ...base, ...change }).map(([k, v]) => `${k}\t${v}`),
  ...h.UNITS.map((u) => `unit\t${u} ${units[u] || 'active'}`),
  ...failed.map((u) => `failed\t${u}`),
  ...Object.entries(apps).map(([a, s]) => `app\t${a} ${s}`),
].join('\n') + '\n';
const status = (text) => {
  const r = spawnSync('bash', [STATUS, 'json'], { input: text, encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const worst = (results) => (results.some((r) => r.level === 'fail') ? 'fail' : results.some((r) => r.level === 'warn') ? 'warn' : 'ok');

test('a healthy server: level ok, and every number in place', { skip }, () => {
  const s = status(facts({ reboot: SECONDS - 3600 }, {}, [], { tallykeeper: 'healthy' }) + 'appuse\ttallykeeper 0.52 41.3MiB\n');
  assert.deepStrictEqual(s.problems, []);
  assert.strictEqual(s.level, 'ok');
  assert.strictEqual(s.server, 'example-web');
  assert.strictEqual(s.time, new Date(SECONDS * 1000).toISOString().replace('.000', ''));
  assert.deepStrictEqual(s.load, [0.08, 0.03, 0.01]);
  assert.deepStrictEqual(s.memory, { total_mb: 3820, used_mb: 496, free_percent: 87, swap_total_mb: 0, swap_used_mb: 0 });
  assert.deepStrictEqual(s.cpu, { usage_percent: null, iowait_percent: null, steal_percent: null }); // no earlier run yet
  assert.deepStrictEqual(s.system, { os: 'Ubuntu 26.04 LTS', kernel: '7.0.0-15-generic', booted: SECONDS - 86400 });
  assert.strictEqual(s.processes, 120);
  assert.strictEqual(s.tcp_connections, 4);
  assert.deepStrictEqual(s.disk, { total_gb: 38, used_percent: 7, inodes_used_percent: 3 });
  assert.deepStrictEqual(s.updates, { waiting: 1, security: 1, last_success: SECONDS - 8 * 3600 });
  assert.strictEqual(s.reboot_pending_since, SECONDS - 3600);
  assert.strictEqual(s.clock_synced, true);
  assert.strictEqual(s.services.caddy, 'active');
  assert.deepStrictEqual(s.apps, { tallykeeper: { state: 'healthy', cpu_percent: 0.52, memory_mb: 41.3 } });
});

test('the level is the one hostctl health gives the same facts', { skip }, () => {
  const cases = [
    [], [{ disk: 85 }], [{ disk: 95 }], [{ inodes: 95 }], [{ memory: 4 }], [{ ntp: 'no' }],
    [{ upgraded: SECONDS - 4 * 86400 }], [{ upgraded: SECONDS - 9 * 86400 }], [{ reboot: SECONDS - 3 * 86400 }],
    [{ links: 'read1' }], [{ current: 'read2' }], [{ links: '0' }],
    [{}, { caddy: 'failed' }, ['caddy.service']], [{}, {}, ['certbot.service']], [{}, { 'sitekeeper-status.timer': 'inactive' }],
    ...['kept', 'none', 'nofile', 'other'].flatMap((s) => [29, 31].map((n) => [{ appbackup: `demo ${s} ${SECONDS - n * 3600}` }])),
    ...['copied', 'uncopied'].flatMap((s) => [31, 35, 37].map((n) => [{ appbackup: `demo ${s} ${SECONDS - n * 3600}` }])),
    [{ appbackup: 'demo none 0' }], [{ appbackup: 'demo kept' }], [{ now: '', upgraded: '', appbackup: `demo kept ${SECONDS}` }],
    ...['disk', 'inodes', 'memory', 'upgraded', 'ntp', 'links', 'current', 'backups'].map((k) => [{ [k]: '' }]),
  ];
  for (const c of cases) {
    const text = facts(...c);
    const js = h.serverInside(h.serverFacts(text));
    const s = status(text);
    assert.strictEqual(s.level, worst(js), `${JSON.stringify(c)}: ${JSON.stringify(s.problems)}`);
    assert.strictEqual(s.problems.length, js.filter((r) => r.level !== 'ok').length, JSON.stringify(c));
  }
  const nothing = status('');
  assert.strictEqual(nothing.level, 'warn');
  assert.strictEqual(nothing.time, null);
  assert.deepStrictEqual(nothing.load, [null, null, null]);
});

test('an app that isn\'t healthy is a problem', { skip }, () => {
  assert.strictEqual(status(facts({}, {}, [], { a: 'running' })).level, 'ok'); // no health check of its own
  assert.strictEqual(status(facts({}, {}, [], { a: 'starting' })).level, 'warn');
  assert.strictEqual(status(facts({}, {}, [], { a: 'not-deployed' })).level, 'warn');
  for (const bad of ['unhealthy', 'exited', 'missing']) assert.strictEqual(status(facts({}, {}, [], { a: bad })).level, 'fail', bad);
});

test('odd text in a fact can\'t break the JSON', { skip }, () => {
  const s = status(facts({ name: 'a"b\\c' }, {}, ['x"y.service']));
  assert.strictEqual(s.server, 'a"b\\c');
  assert.deepStrictEqual(s.failed_units, ['x"y.service']);
});

test('write and path need root; nothing else is a command', { skip: (skip || process.getuid?.() === 0) && 'needs bash, not root' }, () => {
  for (const args of [['write'], ['path'], ['other'], []]) {
    assert.notStrictEqual(spawnSync('bash', [STATUS, ...args], { encoding: 'utf8' }).status, 0, args.join(' '));
  }
});

test('write puts the file in place without the token in any command\'s arguments', { skip }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-status-'));
  try {
    for (const f of ['bin', 'status', 'apps']) fs.mkdirSync(path.join(d, f));
    const token = 'ab'.repeat(24);
    fs.writeFileSync(path.join(d, 'token'), token);
    fs.writeFileSync(path.join(d, 'facts'), `#!/bin/bash\ncat <<'EOF'\n${facts()}EOF\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(d, 'status', 'old.json'), '{}');
    // Only these commands exist for it, and each notes its arguments before it runs.
    for (const c of ['awk', 'basename', 'cat', 'chmod', 'date', 'find', 'head', 'hostname', 'mktemp', 'mv', 'perl', 'rm', 'tr']) {
      fs.writeFileSync(path.join(d, 'bin', c), `#!/bin/bash\nprintf '%s\\n' "${c} $*" >> '${d}/log'\nPATH=/usr/bin:/bin exec ${c} "$@"\n`, { mode: 0o755 });
    }
    fs.writeFileSync(path.join(d, 'bin', 'id'), '#!/bin/bash\necho 0\n', { mode: 0o755 });
    const at = { DIR: 'status', TOKEN_FILE: 'token', APPS: 'apps', FACTS: 'facts', PREV: 'prev' };
    const script = fs.readFileSync(STATUS, 'utf8').replace(/^(DIR|TOKEN_FILE|APPS|FACTS|PREV)=.*$/gm, (_, k) => `${k}='${d}/${at[k]}'`);
    fs.writeFileSync(path.join(d, 'script'), script);
    const bash = spawnSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).stdout.trim();
    const r = spawnSync(bash, [path.join(d, 'script'), 'write'], { encoding: 'utf8', env: { PATH: path.join(d, 'bin') } });
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(fs.readdirSync(path.join(d, 'status')), [`${token}.json`]);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(d, 'status', `${token}.json`), 'utf8')).level, 'ok');
    const log = fs.readFileSync(path.join(d, 'log'), 'utf8');
    assert.match(log, /^perl /m);
    assert.ok(!log.includes(token), log);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('health expects a status site to refuse / (403: its folder can\'t be listed)', () => {
  const site = { domain: 'status.example.com', type: 'status', aliases: [] };
  const [name] = h.siteNames(site);
  assert.deepStrictEqual(name.expect, { status: 403 });
  const ip = ['192.0.2.1'];
  assert.strictEqual(h.siteAnswer(name.host, name.expect, { address: '192.0.2.1', status: 403 }, ip).level, 'ok');
  assert.strictEqual(h.siteAnswer(name.host, name.expect, { address: '192.0.2.1', status: 200, bytes: 5 }, ip).level, 'fail');
});

test('CPU, network and disk are rates since the run before', { skip }, () => {
  const before = `prev_now\t${SECONDS - 60}\nprev_cpustat\t900 0 400 7400 80 0 40 40\nprev_net\teth0 40000 20000\nprev_diskio\t1024 2048\n`;
  const s = status(facts() + before);
  // 840 jiffies, 600 of them idle and 20 waiting on the disk: 26.2% busy.
  assert.deepStrictEqual(s.cpu, { usage_percent: 26.2, iowait_percent: 2.4, steal_percent: 1.2 });
  assert.deepStrictEqual(s.network, { interface: 'eth0', rx_bytes_per_s: 1000, tx_bytes_per_s: 500, rx_total_bytes: 100000, tx_total_bytes: 50000 });
  assert.deepStrictEqual(s.disk_io, { read_bytes_per_s: 51.2, write_bytes_per_s: 102.4 });
  // A counter that went back (a reboot, another interface) gives no rate rather than a wrong one.
  const reset = status(facts() + before.replace('eth0 40000', 'eth0 400000'));
  assert.strictEqual(reset.network.rx_bytes_per_s, null);
  assert.strictEqual(reset.network.tx_bytes_per_s, 500);
});

test('facts: symlinks in releases are counted, and a server without a static site has none', { skip }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-facts-'));
  try {
    const script = fs.readFileSync(path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-facts'), 'utf8').replaceAll('/srv/sites', dir);
    const links = () => /^links\t(.*)$/m.exec(spawnSync('bash', ['-s'], { input: script, encoding: 'utf8' }).stdout)[1];
    assert.strictEqual(links(), 'read0');
    fs.mkdirSync(path.join(dir, 'a.example', 'releases', 'r1', 'sub'), { recursive: true });
    fs.symlinkSync('releases/r1', path.join(dir, 'a.example', 'current')); // this one belongs there
    assert.strictEqual(links(), 'read0');
    fs.symlinkSync('/etc', path.join(dir, 'a.example', 'releases', 'r1', 'sub', 'x'));
    fs.mkdirSync(path.join(dir, 'b.example'));
    fs.symlinkSync('/etc', path.join(dir, 'b.example', 'releases'));
    assert.strictEqual(links(), 'read2');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
