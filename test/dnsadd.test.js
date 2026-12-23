'use strict';
// hostctl dns add: the zone file it writes from what a domain has now. Hetzner and DNS are played here.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const REPO = path.join(__dirname, '..');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-dnsadd-'));
process.env.SITEKEEPER_ROOT = ROOT;
for (const k of Object.keys(process.env)) if (k.startsWith('HETZNER_TOKEN_')) delete process.env[k];
const test = require('node:test');
const assert = require('node:assert');
const dnswire = require('../lib/dnswire');
const dns = require('../lib/commands/dns');
const zones = require('../lib/zones');

const yaml = fs.readFileSync(path.join(REPO, 'server', 'server.yaml'), 'utf8');
fs.mkdirSync(path.join(ROOT, 'server'));
const describe = (text) => fs.writeFileSync(path.join(ROOT, 'server', 'server.yaml'), text);

// hetzner: { project: { zone: rrsets } }; world: { 'name TYPE': values or an rcode }. Returns what was printed.
async function add(domain, { hetzner = { sites: {} }, world = {}, opts } = {}) {
  describe(yaml.replace('203.0.113.10', '198.51.100.7').replace('2001:db8::1', '2001:db8:7::1'));
  const saved = { env: { ...process.env }, fetch: globalThis.fetch, query: dnswire.query, log: console.log };
  for (const p of Object.keys(hetzner)) process.env[`HETZNER_TOKEN_${p.toUpperCase()}`] = p;
  globalThis.fetch = async (url, o) => {
    const [, zone, rrsets] = /\/zones\/([^/?]+)(\/rrsets)?/.exec(url);
    const has = hetzner[o.headers.Authorization.slice(7)][zone];
    if (!has) return new Response('{"error":{"message":"not found"}}', { status: 404 });
    return new Response(JSON.stringify(rrsets ? { rrsets: has } : { zone: { name: zone, ttl: 3600 } }));
  };
  dnswire.query = async (name, type) => {
    const v = world[`${name} ${type}`] || [];
    return typeof v === 'string' ? { rcode: v, answer: [] } : { rcode: 'NOERROR', answer: v.map((value) => ({ name: `${name}.`, type, value })) };
  };
  const lines = [];
  console.log = (s = '') => lines.push(s);
  try { await dns.add(domain, opts); } finally {
    globalThis.fetch = saved.fetch; dnswire.query = saved.query; console.log = saved.log;
    for (const k of Object.keys(process.env)) if (!(k in saved.env)) delete process.env[k];
  }
  const { project, records } = zones.loadZone(domain); // loads: hostctl takes its own file
  return { project, out: lines.join('\n'), has: records.map((r) => `${r.name} ${r.type} ${r.values.join('|')}`) };
}
const OURS = ['@ A 198.51.100.7', '@ AAAA 2001:db8:7::1', 'www CNAME DOMAIN.'];

test('a domain that is not in use gets the server, and no warning', async () => {
  const r = await add('new.example');
  assert.deepStrictEqual(r.has, OURS.map((l) => l.replace('DOMAIN', 'new.example')));
  assert.strictEqual(r.project, 'sites');
  assert.doesNotMatch(r.out, /in use|Couldn't/);
});

test('mail and other services are kept, and a wildcard is one record, not every guess', async () => {
  const world = { 'used.example A': ['192.0.2.1'], 'used.example MX': ['10 mail.old.example.'], 's1._domainkey.used.example TXT': ['"v=DKIM1"'] };
  const spf = '"v=spf1 -all"';
  const wild = new Proxy(world, { get: (o, k) => o[k] || (/ TXT$/.test(k) && !k.startsWith('used.example ') ? [spf] : undefined) });
  const r = await add('used.example', { world: wild });
  assert.ok(r.has.includes('@ MX 10 mail.old.example.') && r.has.includes('s1._domainkey TXT "v=DKIM1"') && r.has.includes(`* TXT ${spf}`), r.has.join('\n'));
  assert.strictEqual(r.has.filter((l) => l.includes('_domainkey')).length, 1);
  assert.match(r.out, /192\.0\.2\.1[^]*in use/);
});

test('a question without a proper answer is not "has none"', async () => {
  const all = await add('broken.example', { world: { 'broken.example MX': 'SERVFAIL' } });
  assert.match(all.out, /Couldn't look up: @ MX \(SERVFAIL\)[^]*its records have to be in the file too/);
  const one = await add('partly.example', { world: { 'partly.example A': ['192.0.2.1'], '_dmarc.partly.example TXT': 'REFUSED' } });
  assert.match(one.out, /Couldn't look up: _dmarc TXT \(REFUSED\)/);
});

test('a zone at Hetzner is taken from there, whichever project has it; www next to a TXT gets addresses', async () => {
  const rr = (name, type, value) => ({ name, type, ttl: null, records: [{ value }] });
  const zone = [rr('@', 'A', '192.0.2.1'), rr('www', 'A', '192.0.2.1'), rr('www', 'TXT', '"verify"'), rr('shop', 'A', '192.0.2.9'), rr('@', 'NS', 'hydrogen.ns.hetzner.com.')];
  const r = await add('there.example', { hetzner: { sites: { 'there.example': zone }, dns: {} } });
  assert.strictEqual(r.project, 'sites');
  assert.deepStrictEqual(r.has.sort(), ['@ A 198.51.100.7', '@ AAAA 2001:db8:7::1', 'shop A 192.0.2.9', 'www A 198.51.100.7', 'www AAAA 2001:db8:7::1', 'www TXT "verify"']);
});

test('a new zone goes in the dns project when there is a token for it', async () => {
  assert.strictEqual((await add('second.example', { hetzner: { sites: {}, dns: {} } })).project, 'dns');
});

test("the example's server never gets into a zone file", async () => {
  describe(yaml);
  await assert.rejects(dns.add('early.example'), /still describes the example's server/);
  assert.ok(!fs.existsSync(zones.zonePath('early.example')));
});

test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
