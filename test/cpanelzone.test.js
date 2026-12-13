'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { convert } = require('../lib/cpanelzone');

const e = (s) => Buffer.from(s).toString('base64');
const rec = (dname, type, data, ttl = 14400) => ({ type: 'record', record_type: type, dname_b64: e(dname), data_b64: data.map(e), ttl });

test('converts a cPanel zone: drops SOA and apex NS, groups sets, keeps TXT quoted', () => {
  const lines = [
    { type: 'control', text_b64: e('$TTL 14400') },
    rec('example.com.', 'SOA', ['ns1.nordicway.dk.', 'server.nordicway.dk.', '1', '3600', '1800', '1209600', '86400'], 86400),
    rec('example.com.', 'NS', ['ns1.nordicway.dk.']),
    rec('example.com.', 'A', ['203.0.113.10']),
    rec('example.com.', 'MX', ['20', 'mailsec.protonmail.ch.']),
    rec('example.com.', 'MX', ['10', 'mail.protonmail.ch.']),
    rec('example.com.', 'TXT', ['v=spf1 include:_spf.protonmail.ch -all']),
    rec('www.example.com.', 'CNAME', ['example.com.'], 300),
    rec('protonmail._domainkey', 'CNAME', ['protonmail.domainkey.x.domains.proton.ch.']),
    rec('long.example.com.', 'TXT', ['part "one"', 'part two']),
    rec('webmail.example.com.', 'A', ['198.51.100.5']),
  ];
  const z = convert('example.com', lines);
  assert.strictEqual(z.ttl, 14400);
  const byKey = Object.fromEntries(z.records.map((r) => [`${r.name} ${r.type}`, r]));
  assert.deepStrictEqual(Object.keys(byKey).sort(), ['@ A', '@ MX', '@ TXT', 'long TXT', 'protonmail._domainkey CNAME', 'webmail A', 'www CNAME']);
  assert.deepStrictEqual(byKey['@ MX'].values, ['20 mailsec.protonmail.ch.', '10 mail.protonmail.ch.']);
  assert.strictEqual(byKey['@ MX'].ttl, null); // the zone default
  assert.strictEqual(byKey['www CNAME'].ttl, 300);
  assert.deepStrictEqual(byKey['@ TXT'].values, ['"v=spf1 include:_spf.protonmail.ch -all"']);
  assert.deepStrictEqual(byKey['long TXT'].values, ['"part \\"one\\"" "part two"']);
  assert.deepStrictEqual(z.cpanelOnly, ['webmail A']);
  assert.deepStrictEqual(z.warnings, []);
});

test('ACME challenges are skipped; cPanel names and addon shadows are flagged', () => {
  const z = convert('example.com', [
    rec('_acme-challenge', 'TXT', ['token']),
    rec('webmail.private', 'A', ['198.51.100.5']),
    rec('shop.org', 'A', ['198.51.100.5']),
    rec('www.shop.org', 'A', ['198.51.100.5']),
    rec('private', 'A', ['198.51.100.5']),
  ], { addons: ['shop.org'] });
  assert.deepStrictEqual(z.skippedAcme, ['_acme-challenge TXT']);
  assert.deepStrictEqual(z.cpanelOnly.sort(), ['shop.org A', 'webmail.private A', 'www.shop.org A']);
});

test('a target without a final dot is read as relative, with a warning', () => {
  const z = convert('example.com', [rec('photos', 'CNAME', ['nas'])]);
  assert.deepStrictEqual(z.records[0].values, ['nas.example.com.']);
  assert.strictEqual(z.warnings.length, 1);
});

test('names outside the zone are refused', () => {
  assert.throws(() => convert('example.com', [rec('other.org.', 'A', ['203.0.113.1'])]), /outside/);
});

test('mixed TTLs in one set use the lowest, with a warning', () => {
  const z = convert('example.com', [rec('a', 'A', ['203.0.113.1'], 600), rec('a', 'A', ['203.0.113.2'], 300)]);
  assert.strictEqual(z.records[0].ttl, 300);
  assert.match(z.warnings[0], /TTLs/);
});
