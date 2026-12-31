'use strict';
// hostctl health [--quiet]: is everything all right? Read-only: nothing is changed anywhere.
// Exit code 0 when all is well, 1 when there is something to look at. --quiet prints only that.
// What counts as healthy is in lib/health.js.

const https = require('node:https');
const tls = require('node:tls');
const apps = require('../apps');
const health = require('../health');
const hetzner = require('../hetzner');
const remotedig = require('../remotedig');
const sites = require('../sites');
const ssh = require('../ssh');
const whois = require('../whois');
const zones = require('../zones');
const server = require('./server');

const AREAS = [['sites', 'Sites'], ['domains', 'Domains'], ['dns', 'DNS at Hetzner'], ['server', 'Server'], ['nas', 'NAS']];
const TIMEOUT = 15000;

// A second try after a moment, so one lost packet isn't reported as an outage.
async function twice(fn) {
  try {
    return await fn();
  } catch {
    await new Promise((r) => setTimeout(r, 3000));
    return fn();
  }
}

// One check that can't be made must not stop the others, or pass for a good result.
async function guard(area, what, level, fn) {
  try {
    return [await fn()].flat();
  } catch (e) {
    return [health.result(level, area, `${what}: ${e.message || e.code || e}`)];
  }
}

// GET https://<host>/ without following redirects. An invalid certificate is an error here.
function get(host, path = '/') {
  return new Promise((resolve, reject) => {
    const req = https.get({ host, path, agent: false, timeout: TIMEOUT, headers: { 'User-Agent': 'hostctl' } }, (res) => {
      const c = res.socket.getPeerCertificate();
      const got = { status: res.statusCode, location: res.headers.location, address: res.socket.remoteAddress, cert: { validFrom: c.valid_from, validTo: c.valid_to }, bytes: 0 };
      res.on('data', (d) => { got.bytes += d.length; });
      res.on('end', () => resolve(got));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`no answer within ${TIMEOUT / 1000} seconds`)));
    req.on('error', reject);
  });
}

// The certificate a name serves. An invalid one is an error.
function certificate(host) {
  return new Promise((resolve, reject) => {
    const sock = tls.connect({ host, port: 443, servername: host, timeout: TIMEOUT }, () => {
      const c = sock.getPeerCertificate();
      sock.destroy();
      resolve({ validFrom: c.valid_from, validTo: c.valid_to });
    });
    sock.on('timeout', () => sock.destroy(new Error(`no answer within ${TIMEOUT / 1000} seconds`)));
    sock.on('error', reject);
  });
}

async function checkName({ host, expect }, addresses, now) {
  const got = await twice(() => get(host, expect.path)).catch((e) => ({ error: e.message || e.code || String(e) }));
  const out = [health.siteAnswer(host, expect, got, addresses)];
  // A path that is an app shares its site's certificate, which is judged there.
  if (got.cert && !expect.under) out.push(health.cert('sites', host, got.cert, now));
  return out;
}

function checkSites(want, now) {
  const addresses = [want.ipv4, want.ipv6].filter(Boolean);
  const live = sites.listSites().map((d) => sites.loadSite(d)).filter((s) => s.live);
  return live.flatMap(health.siteNames).map((n) => checkName(n, addresses, now));
}

// later: gets the checks that may need ssh, which blocks while it runs.
async function checkZone(name, now, later) {
  const file = zones.loadZone(name);
  const api = hetzner.forProject(file.project);
  const remote = await api.getZone(name);
  const changes = remote ? zones.zoneChanges(file, remote, await api.listRRSets(name)) : [];
  const out = [health.zone(name, remote, changes)];
  if (!remote) return out;
  const nameservers = remote.authoritative_nameservers?.assigned || [];
  const what = `${name}: couldn't ask the registry`;
  out.push(...await guard('domains', what, 'warn', async () => {
    const w = await twice(() => whois.lookup(name));
    if (w.nameservers.length && w.dnssec !== null) return health.domain(name, w, nameservers, now);
    // Its whois leaves them out, or lists them its own way. Its DNS has them for certain.
    later.push(() => guard('domains', what, 'warn', async () => {
      const d = await remotedig.atRegistry(name);
      return health.domain(name, { ...w, nameservers: d.nameservers, dnssec: d.ds.length ? 'signed' : 'unsigned' }, nameservers, now);
    }));
    return [];
  }));
  return out;
}

async function checkHetzner(now) {
  const want = server.loadServer();
  const cur = await server.current(want);
  const { images } = await cur.h.request('GET', '/images?type=backup&per_page=50');
  // As server.yaml has it; a difference from Hetzner is one of the changes. Not in the file: as it is there.
  const on = want.backups ?? !!cur.server.backup_window;
  return [...health.hetznerServer(cur.server, server.changesFor(want, cur)), health.backups(images, want.id, now, on)];
}

// The names that lead home: CNAMEs to the NAS's own synology.me name.
function nasNames() {
  return zones.listZones().map(zones.loadZone).flatMap((z) => z.records
    .filter((r) => r.type === 'CNAME' && r.values.some((v) => /\.synology\.me\.$/.test(v)))
    .map((r) => `${r.name}.${z.zone}`));
}

module.exports = async function run(args, opts) {
  const now = new Date();
  const want = server.loadServer();
  const nas = nasNames();
  const closed = want.nas_closed_ports ?? health.HOME_PORTS;
  const later = [];

  // Everything that only waits on the network, together.
  const found = await Promise.all([
    ...checkSites(want, now),
    ...zones.listZones().map((z) => guard('dns', z, 'warn', () => checkZone(z, now, later))),
    guard('server', 'couldn\'t ask Hetzner about the server', 'warn', () => checkHetzner(now)),
    ...nas.map((n) => guard('nas', `${n}: not reached from this computer (it only answers at home)`, 'warn', async () => health.cert('nas', n, await twice(() => certificate(n)), now))),
  ]);
  // ssh blocks while it runs, so it comes afterwards.
  for (const check of later) found.push(await check());
  found.push(await guard('server', 'couldn\'t log in to the server', 'fail', () => {
    const facts = health.serverFacts(ssh.run(health.SERVER_SCRIPT));
    return [...health.serverInside(facts), ...health.installedApps(facts, apps.listApps())];
  }));
  if (nas.length && closed.length) found.push(await guard('nas', 'couldn\'t try home\'s ports from the server', 'warn', () => health.homePorts(ssh.run(health.homeScript(nas[0], closed)), closed)));

  const results = found.flat();
  const problems = results.filter((r) => r.level !== 'ok');
  const mark = { ok: 'ok  ', warn: 'WARN', fail: 'FAIL' };
  for (const [area, title] of AREAS) {
    const mine = (opts.quiet ? problems : results).filter((r) => r.area === area);
    if (!mine.length) continue;
    console.log(title);
    for (const r of mine) console.log(`  ${mark[r.level]}  ${r.text}`);
    console.log();
  }
  const fails = problems.filter((r) => r.level === 'fail').length;
  console.log(problems.length
    ? `${fails} failing, ${problems.length - fails} to look at, ${results.length - problems.length} fine.`
    : `All ${results.length} checks are fine.`);
  if (problems.length) process.exitCode = 1;
};
