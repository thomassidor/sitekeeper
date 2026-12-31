'use strict';
// The example configuration (examples/: zones, sites, server.yaml, an app), not whatever is in this repo's own.
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const h = require('../lib/health');

const now = new Date('2026-12-11T12:00:00Z');
const inDays = (n) => new Date(+now + n * 24 * 3600 * 1000).toISOString();
const levels = (results) => results.map((r) => r.level);
const problems = (results) => results.filter((r) => r.level !== 'ok').map((r) => `${r.level} ${r.text}`);

test('a certificate is judged by the share of its life left', () => {
  const level = (from, to) => h.cert('sites', 'x', { validFrom: inDays(from), validTo: inDays(to) }, now).level;
  assert.strictEqual(level(-1, 89), 'ok');
  assert.strictEqual(level(-60, 30), 'ok'); // renewal is only just due
  assert.strictEqual(level(-70, 20), 'warn');
  assert.strictEqual(level(-82, 8), 'fail');
  assert.strictEqual(level(-91, -1), 'fail');
  assert.strictEqual(level(-3, 3), 'ok'); // a six-day certificate halfway
  assert.strictEqual(h.cert('sites', 'x', {}, now).level, 'warn');
});

test('a site must answer from the server, with the right page or redirect', () => {
  const ip = ['192.0.2.1'];
  const level = (expect, got) => h.siteAnswer('a.example', expect, { address: '192.0.2.1', ...got }, ip).level;
  const page = { page: true };
  const redirect = { redirect: 'https://b.example/' };
  assert.strictEqual(level(page, { status: 200, bytes: 10 }), 'ok');
  assert.strictEqual(level(page, { status: 200, bytes: 0 }), 'fail');
  assert.strictEqual(level(page, { status: 404, bytes: 10 }), 'fail');
  assert.strictEqual(level(page, { error: 'certificate has expired' }), 'fail');
  assert.strictEqual(level(page, { status: 200, bytes: 10, address: '198.51.100.9' }), 'fail');
  assert.strictEqual(level(redirect, { status: 301, location: 'https://b.example/' }), 'ok');
  assert.strictEqual(level(redirect, { status: 301, location: 'https://evil.example/' }), 'fail');
  assert.strictEqual(level(redirect, { status: 200, bytes: 10 }), 'fail');
});

test('a site\'s names: its own, and aliases that redirect to it', () => {
  assert.deepStrictEqual(h.siteNames({ type: 'static', domain: 'a.example', aliases: ['www.a.example'] }), [
    { host: 'a.example', expect: { page: true, path: '/' } },
    { host: 'www.a.example', expect: { redirect: 'https://a.example/' } },
  ]);
  // An app is asked for its health path, since its front page may well be a redirect to a login.
  assert.deepStrictEqual(h.siteNames({ type: 'app', domain: 'c.example', aliases: [], healthPath: '/healthz' }), [
    { host: 'c.example', expect: { page: true, path: '/healthz' } },
  ]);
  // A path of a static site that is an app is asked for as well, by its own health path.
  const withApp = h.siteNames({ type: 'static', domain: 'd.example', aliases: [], apps: [{ path: '/demo', healthPath: '/demo/healthz' }] });
  assert.deepStrictEqual(withApp, [
    { host: 'd.example', expect: { page: true, path: '/' } },
    { host: 'd.example', expect: { page: true, path: '/demo/healthz', under: '/demo' } },
  ]);
  assert.match(h.siteAnswer('d.example', withApp[1].expect, { address: '192.0.2.1', status: 502, bytes: 0 }, ['192.0.2.1']).text, /^https:\/\/d\.example\/demo: answers 502/);
  assert.deepStrictEqual(h.siteNames({ type: 'redirect', domain: 'b.example', to: 'https://a.example', aliases: ['www.b.example'] }), [
    { host: 'b.example', expect: { redirect: 'https://a.example/' } },
    { host: 'www.b.example', expect: { redirect: 'https://a.example/' } },
  ]);
});

test('a domain: expiry, nameservers, DNSSEC, status and transfer lock', () => {
  const ns = ['hydrogen.ns.hetzner.com.', 'helium.ns.hetzner.de.'];
  const good = { expires: inDays(200), nameservers: ['helium.ns.hetzner.de', 'hydrogen.ns.hetzner.com'], dnssec: 'unsigned', status: ['clientTransferProhibited'] };
  const check = (change, name = 'a.com') => levels(h.domain(name, { ...good, ...change }, ns, now));
  assert.deepStrictEqual(check({}), ['ok']);
  assert.deepStrictEqual(check({ dnssec: 'Unsigned delegation', status: ['Active'] }, 'a.dk'), ['ok']);
  assert.deepStrictEqual(check({ expires: inDays(30) }), ['warn']);
  assert.deepStrictEqual(check({ expires: inDays(5) }), ['fail']);
  assert.deepStrictEqual(check({ expires: inDays(-5) }), ['fail']);
  assert.deepStrictEqual(check({ expires: null }), ['warn']);
  assert.deepStrictEqual(check({ expires: null }, 'a.de'), ['ok']); // DENIC tells nobody
  assert.deepStrictEqual(check({ expires: inDays(5) }, 'a.de'), ['fail']);
  assert.deepStrictEqual(check({ nameservers: ['ns1.elsewhere.example'] }), ['ok', 'fail']);
  assert.deepStrictEqual(check({ nameservers: [] }), ['ok', 'warn']);
  assert.deepStrictEqual(check({ dnssec: 'signedDelegation' }), ['ok', 'fail']);
  assert.deepStrictEqual(check({ status: ['clientTransferProhibited', 'clientHold'] }), ['ok', 'fail']);
  assert.deepStrictEqual(check({ status: ['ok'] }), ['ok', 'warn']);
});

test('a missing or differing zone, and settings that differ at Hetzner', () => {
  assert.strictEqual(h.zone('a.com', null, []).level, 'fail');
  assert.strictEqual(h.zone('a.com', {}, [{}]).level, 'warn');
  assert.strictEqual(h.zone('a.com', {}, []).level, 'ok');
  assert.deepStrictEqual(levels(h.hetznerServer({ name: 's', status: 'running' }, [])), ['ok', 'ok']);
  assert.deepStrictEqual(levels(h.hetznerServer({ name: 's', status: 'off' }, [{ op: 'enable_backup' }])), ['fail', 'warn']);
  const other = h.hetznerServer({ name: 's', status: 'running' }, [{ op: 'other_firewall', firewall: { name: 'old-one' } }]);
  assert.deepStrictEqual(levels(other), ['ok', 'ok', 'warn']);
  assert.match(other[2].text, /old-one/);
});

test('the newest finished backup of this server counts', () => {
  const image = (d, change) => ({ type: 'backup', status: 'available', created: inDays(d), created_from: { id: 1 }, ...change });
  const level = (...images) => h.backups(images, 1, now).level;
  assert.strictEqual(level(image(-6), image(-0.5)), 'ok');
  assert.strictEqual(level(image(-2)), 'warn');
  assert.strictEqual(level(image(-5)), 'fail');
  assert.strictEqual(level(), 'fail');
  assert.deepStrictEqual(h.backups([], 1, now, false), { level: 'ok', area: 'server', text: 'no Hetzner backups, as in server.yaml' });
  assert.strictEqual(level(image(-0.5, { status: 'creating' })), 'fail');
  assert.strictEqual(level(image(-0.5, { created_from: { id: 2 } })), 'fail');
});

const SECONDS = 1796990000;
const lines = {
  now: SECONDS, disk: 7, inodes: 3, memory: 87, ntp: 'yes', upgraded: SECONDS - 8 * 3600, pending: '1;1', links: 'read0', current: 'read0', backups: 'read',
};
const { UNITS } = h;
const report = (change = {}, units = {}, failed = []) => [
  ...Object.entries({ ...lines, ...change }).map(([k, v]) => `${k}\t${v}`),
  ...UNITS.map((u) => `unit\t${u} ${units[u] || 'active'}`),
  ...failed.map((u) => `failed\t${u}`),
].join('\n');
const inside = (...a) => problems(h.serverInside(h.serverFacts(report(...a))));

test('a healthy server has no problems', () => {
  assert.deepStrictEqual(inside(), []);
  assert.deepStrictEqual(inside({ reboot: SECONDS - 3600 }), []); // tonight's
});

test('each server problem is reported once', () => {
  const one = (found, start) => { assert.strictEqual(found.length, 1, found.join('\n')); assert.ok(found[0].startsWith(start), found[0]); };
  one(inside({ disk: 85 }), 'warn disk');
  one(inside({ disk: 95 }), 'fail disk');
  one(inside({ inodes: 95 }), 'fail number of files');
  one(inside({ memory: 4 }), 'warn memory');
  one(inside({ ntp: 'no' }), 'warn the clock');
  one(inside({ upgraded: SECONDS - 4 * 86400 }), 'warn automatic updates');
  one(inside({ upgraded: SECONDS - 9 * 86400 }), 'fail automatic updates');
  one(inside({ reboot: SECONDS - 3 * 86400 }), 'warn a reboot');
  one(inside({ links: 'read1' }), 'fail 1 symlink');
  one(inside({ current: 'read1' }), 'fail 1 site with a current');
  one(inside({}, { caddy: 'failed' }, ['caddy.service']), 'fail caddy');
  one(inside({}, {}, ['certbot.service']), 'warn failed on the server: certbot.service');
});

test('an app\'s database backup that is late or missing is a warning, with room for a new app', () => {
  const HOUR = 3600;
  const app = (state, hours) => inside({ appbackup: `demo ${state} ${SECONDS - hours * HOUR}` });
  for (const state of ['kept', 'none', 'nofile']) {
    assert.deepStrictEqual(app(state, 1), [], state);
    assert.deepStrictEqual(app(state, 26), [], state); // a night of 25 hours, and the timer's delay
    assert.strictEqual(app(state, 31).length, 1, state);
  }
  assert.deepStrictEqual(app('kept', 31), ['warn app demo\'s newest database backup is 31 hours old']);
  assert.deepStrictEqual(app('kept', 24 * 9), ['warn app demo\'s newest database backup is 9 days old']);
  assert.deepStrictEqual(app('none', 31), ['warn app demo\'s database has no backup']);
  assert.deepStrictEqual(app('nofile', 31), ['warn app demo\'s database isn\'t there to back up']);
  // stat gives 0 when the file system doesn't know when a file was made.
  for (const odd of ['demo none 0', 'demo kept', 'demo other 1', `demo other ${SECONDS}`]) {
    assert.deepStrictEqual(inside({ appbackup: odd }), ['warn app demo\'s database backups: couldn\'t be checked'], odd);
  }
  // Each app for itself.
  const two = h.serverInside(h.serverFacts(`${report()}\nappbackup\ta kept ${SECONDS - HOUR}\nappbackup\tb kept ${SECONDS - 50 * HOUR}\n`));
  assert.deepStrictEqual(problems(two), ['warn app b\'s newest database backup is 2 days old']);
});

test('what couldn\'t be read is never reported as fine', () => {
  for (const k of ['disk', 'inodes', 'memory', 'upgraded', 'ntp', 'links', 'current', 'backups']) assert.strictEqual(inside({ [k]: '' }).length, 1, k);
  assert.strictEqual(inside({ links: '0' }).length, 1); // find was refused
  const nothing = h.serverInside(h.serverFacts(''));
  assert.ok(nothing.length > 5);
  assert.ok(nothing.every((r) => r.level === 'warn'));
});

test('ports at home: closed is fine, open or unknown isn\'t', () => {
  const closed = h.HOME_PORTS.map((p) => `closed ${p}`).join('\n');
  assert.strictEqual(h.homePorts(`ip 192.0.2.1\n${closed}\n`).level, 'ok');
  assert.strictEqual(h.homePorts(`ip 192.0.2.1\n${closed.replace('closed 80', 'open 80')}\n`).level, 'warn');
  assert.strictEqual(h.homePorts('ip \n').level, 'warn');
  // Other ports than those, from server.yaml: only they are tried and judged.
  assert.match(h.homeScript('nas.example', [80, 5001]), /^for port in 80 5001; do$/m);
  assert.strictEqual(h.homePorts('ip 192.0.2.1\nclosed 80\nclosed 5001\n', [80, 5001]).level, 'ok');
  assert.match(h.homePorts('ip 192.0.2.1\nopen 80\nclosed 5001\n', [80, 5001]).text, /on port 80, .*nas_closed_ports/);
});

test('the server script counts a current that leaves its releases, and nothing else', { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-current-'));
  const part = h.SERVER_SCRIPT.slice(h.SERVER_SCRIPT.indexOf('odd=0'));
  const count = () => {
    const r = spawnSync('bash', ['-c', `p() { printf '%s\\t%s\\n' "$1" "$2"; }\n${part.replace(/\/srv\/sites\//g, `${root}/`)}`], { encoding: 'utf8' });
    return h.serverFacts(r.stdout).current;
  };
  const site = (name, target) => {
    fs.mkdirSync(path.join(root, name, 'releases', '2026-12-10T08-53-00Z'), { recursive: true });
    if (target) fs.symlinkSync(target, path.join(root, name, 'current'));
  };
  try {
    assert.strictEqual(count(), 'read0'); // no sites
    site('a.example', 'releases/2026-12-10T08-53-00Z');
    site('b.example'); // never deployed
    assert.strictEqual(count(), 'read0');
    site('c.example', '/var/lib/caddy');
    site('d.example', 'releases/../../c.example');
    site('e.example', 'releases/2026-12-11T00-00-00Z'); // gone
    fs.symlinkSync('/etc', path.join(root, 'f.example'));
    fs.mkdirSync(path.join(root, 'g.example', 'current'), { recursive: true }); // a folder, not a link
    assert.strictEqual(count(), 'read5');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
