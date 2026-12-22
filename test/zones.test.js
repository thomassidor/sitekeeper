'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { diff, isMail, formatChange, zoneChanges, applyOrder } = require('../lib/zones');
const hetzner = require('../lib/hetzner');

const rec = (name, type, values, ttl = null) => ({ name, type, ttl, values });

test('no changes when file and Hetzner match (value order ignored)', () => {
  const a = [rec('@', 'MX', ['10 mail.protonmail.ch.', '20 mailsec.protonmail.ch.'])];
  const b = [rec('@', 'MX', ['20 mailsec.protonmail.ch.', '10 mail.protonmail.ch.'])];
  assert.deepStrictEqual(diff(a, b), []);
});

test('create, set, ttl and delete are detected', () => {
  const desired = [rec('@', 'A', ['203.0.113.10'], 300), rec('www', 'CNAME', ['example.com.']), rec('new', 'A', ['203.0.113.11'])];
  const current = [rec('@', 'A', ['198.51.100.5'], 3600), rec('www', 'CNAME', ['example.com.']), rec('old', 'A', ['198.51.100.6'])];
  const ops = diff(desired, current).map((c) => `${c.op} ${c.record.name}`).sort();
  assert.deepStrictEqual(ops, ['create new', 'delete old', 'set @', 'ttl @']);
});

test('SOA, apex NS and ACME challenges are ignored', () => {
  const current = [rec('@', 'SOA', ['x']), rec('@', 'NS', ['hydrogen.ns.hetzner.com.']), rec('_acme-challenge', 'TXT', ['"t"']), rec('_acme-challenge.photos', 'TXT', ['"t"'])];
  assert.deepStrictEqual(diff([], current), []);
});

test('a CNAME or NS at an ACME challenge name is not hidden: it hands out certificates for the name', () => {
  const current = [rec('_acme-challenge', 'CNAME', ['x.example.org.']), rec('_acme-challenge.www', 'NS', ['ns.example.org.'])];
  assert.deepStrictEqual(diff([], current).map((c) => `${c.op} ${c.record.name} ${c.record.type}`), ['delete _acme-challenge CNAME', 'delete _acme-challenge.www NS']);
});

test('mail records are flagged', () => {
  assert.ok(isMail(rec('@', 'MX', ['10 mail.protonmail.ch.'])));
  assert.ok(isMail(rec('protonmail._domainkey', 'CNAME', ['x.'])));
  assert.ok(isMail(rec('_dmarc', 'TXT', ['"v=DMARC1; p=quarantine"'])));
  assert.ok(isMail(rec('@', 'TXT', ['"v=spf1 include:_spf.protonmail.ch ~all"'])));
  assert.ok(!isMail(rec('@', 'A', ['203.0.113.10'])));
  const [c] = diff([], [rec('@', 'MX', ['10 mail.protonmail.ch.'])]);
  assert.match(formatChange(c), /\[MAIL\]/);
});

test('client paginates record sets and sends the token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers.Authorization });
    const page = Number(new URL(url).searchParams.get('page'));
    const body = { rrsets: [{ name: `r${page}`, type: 'A', ttl: null, records: [{ value: '203.0.113.1' }] }], meta: { pagination: { next_page: page < 2 ? page + 1 : null } } };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const api = hetzner.client('t0k', { fetchImpl });
  const sets = await api.listRRSets('example.com');
  assert.strictEqual(sets.length, 2);
  assert.match(calls[0].url, /\/v1\/zones\/example\.com\/rrsets\?page=1/);
  assert.strictEqual(calls[0].auth, 'Bearer t0k');
});

test('the zone\'s default ttl is part of the plan', async () => {
  const file = { ttl: 300, records: [rec('@', 'A', ['203.0.113.10'])] };
  const rrsets = [{ name: '@', type: 'A', ttl: null, records: [{ value: '203.0.113.10' }] }];
  assert.deepStrictEqual(zoneChanges(file, { ttl: 3600 }, rrsets).map(formatChange), ["~ the zone's default ttl 3600 -> 300"]);
  assert.deepStrictEqual(zoneChanges(file, { ttl: 300 }, rrsets), []);
  assert.deepStrictEqual(zoneChanges({ ...file, ttl: null }, { ttl: 3600 }, rrsets), []); // the file doesn't say
  assert.deepStrictEqual(zoneChanges(file, null, []).map((c) => c.op), ['create']); // created with it

  let sent;
  const fetchImpl = async (url, init) => { sent = [init.method, new URL(url).pathname, init.body]; return { ok: true, status: 201, text: async () => '{}' }; };
  await hetzner.client('t0k', { fetchImpl }).changeZoneTTL('example.com', 300);
  assert.deepStrictEqual(sent, ['POST', '/v1/zones/example.com/actions/change_ttl', '{"ttl":300}']);
});

test('apply creates before it deletes, except where a CNAME can\'t share the name', () => {
  const plan = (want, have) => applyOrder(diff(want, have)).map((c) => `${c.op} ${c.record.name} ${c.record.type}`);
  assert.deepStrictEqual(plan([rec('new', 'A', ['203.0.113.10'])], [rec('old', 'A', ['203.0.113.10'])]), ['create new A', 'delete old A']);
  // A and AAAA give way to a CNAME, and the other way round.
  assert.deepStrictEqual(plan([rec('art', 'CNAME', ['example.com.'])], [rec('art', 'A', ['203.0.113.10']), rec('old', 'A', ['203.0.113.10']), rec('art', 'AAAA', ['2001:db8::1'])]),
    ['delete art A', 'delete art AAAA', 'create art CNAME', 'delete old A']);
  assert.deepStrictEqual(plan([rec('art', 'A', ['203.0.113.10'])], [rec('art', 'CNAME', ['example.com.'])]), ['delete art CNAME', 'create art A']);
});
