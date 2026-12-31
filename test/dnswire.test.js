'use strict';
const test = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const net = require('node:net');
const { buildQuery, parseResponse, query } = require('../lib/dnswire');
const whois = require('../lib/whois');

// Builds a response to `query` with the given answer records (rdata already encoded).
function respond(query, { flags = 0x8400, answers = [] } = {}) {
  const buf = Buffer.from(query);
  buf.writeUInt16BE(flags, 2);
  buf.writeUInt16BE(answers.length, 6);
  const parts = answers.map(({ type, ttl = 300, rdata }) => {
    const head = Buffer.alloc(12);
    head.writeUInt16BE(0xc00c, 0); // pointer to the question's name
    head.writeUInt16BE(type, 2);
    head.writeUInt16BE(1, 4);
    head.writeUInt32BE(ttl, 6);
    head.writeUInt16BE(rdata.length, 10);
    return Buffer.concat([head, rdata]);
  });
  return Buffer.concat([buf, ...parts]);
}

test('query has the RD bit only when recursive', () => {
  assert.strictEqual(buildQuery(1, 'example.com', 'A').readUInt16BE(2), 0x0100);
  assert.strictEqual(buildQuery(1, 'example.com', 'A', { recursive: false }).readUInt16BE(2), 0);
});

test('parses A, AAAA, TXT, DS and the authoritative flag', () => {
  const q = buildQuery(7, 'Example.com', 'A');
  const aaaa = Buffer.from('20010db8000000000000000000000001', 'hex');
  const txt = Buffer.concat([Buffer.from([5]), Buffer.from('hello'), Buffer.from([5]), Buffer.from('world')]);
  const ds = Buffer.concat([Buffer.from([0x30, 0x39, 13, 2]), Buffer.from('abcd', 'hex')]);
  const res = parseResponse(respond(q, {
    answers: [
      { type: 1, rdata: Buffer.from([203, 0, 113, 10]) },
      { type: 28, rdata: aaaa },
      { type: 16, rdata: txt },
      { type: 43, rdata: ds },
    ],
  }));
  assert.strictEqual(res.rcode, 'NOERROR');
  assert.strictEqual(res.authoritative, true);
  assert.deepStrictEqual(res.answer.map((r) => r.value), ['203.0.113.10', '2001:db8::1', '"hello" "world"', '12345 13 2 ABCD']);
  assert.strictEqual(res.answer[0].name, 'example.com.');
});

test('a refused, non-authoritative answer is reported as such', () => {
  const res = parseResponse(respond(buildQuery(9, 'example.com', 'NS', { recursive: false }), { flags: 0x8005 }));
  assert.strictEqual(res.rcode, 'REFUSED');
  assert.strictEqual(res.authoritative, false);
});

test('whois reads the words and days of other registries', () => {
  const read = (raw) => { const w = whois.parse(raw); return [w.expires, w.nameservers, w.dnssec]; };
  assert.deepStrictEqual(read('status:        ACTIVE\nExpiry Date:   2029-07-18T08:26:59Z\nnserver:       ns1.example.net\nnserver:       ns2.example.net\n'), ['2029-07-18T08:26:59Z', ['ns1.example.net', 'ns2.example.net'], null]); // .fr
  assert.deepStrictEqual(read('expires............: 5.8.2029 15:02:40\nnserver............: ns1.example.net [192.0.2.1] [OK]\ndnssec.............: unsigned\n'), ['2029-08-05', ['ns1.example.net'], 'unsigned']); // .fi
  assert.deepStrictEqual(read('nameservers:      ns1.example.net.\nrenewal date:     2027.03.10 13:00:00\ndnssec:           Unsigned\n'), ['2027-03-10', [], 'Unsigned']); // .pl
  assert.deepStrictEqual(read('Expire Date:        2026-12-31\n  DNSSEC:           no\nNameservers\n  ns1.example.net\n'), ['2026-12-31', [], 'no']); // .it
  assert.deepStrictEqual(read('expire:       15.03.2027\nnserver:      ns1.example.net (192.0.2.1)\n'), ['2027-03-15', ['ns1.example.net'], null]); // .cz
  assert.deepStrictEqual(read('renewal date:     not defined\ndnssec:           Unsigned\n'), [null, [], 'Unsigned']);
  assert.deepStrictEqual(read('Domain: example.de\nStatus: connect\n'), [null, [], null]); // .de
});

test('a registry without a whois server is asked over RDAP', () => {
  const w = whois.parseRdap({
    status: ['active', 'client transfer prohibited'], secureDNS: { delegationSigned: false },
    events: [{ eventAction: 'registration', eventDate: '2020-01-01T00:00:00Z' }, { eventAction: 'expiration', eventDate: '2030-01-01T00:00:00Z' }],
    nameservers: [{ ldhName: 'NS1.example.net.' }], entities: [{ roles: ['registrar'], vcardArray: ['vcard', [['version', {}, 'text', '4.0'], ['fn', {}, 'text', 'Example Registrar']]] }],
  });
  assert.deepStrictEqual(w, { registrar: 'Example Registrar', expires: '2030-01-01T00:00:00Z', created: '2020-01-01T00:00:00Z', dnssec: 'unsigned', status: ['active', 'clienttransferprohibited'], nameservers: ['ns1.example.net'] });
  assert.deepStrictEqual(whois.parseRdap({}), { registrar: null, expires: null, created: null, dnssec: null, status: [], nameservers: [] });
});

test('whois parses .dk and .com records', () => {
  const dk = whois.parse('Domain: x.dk\nRegistered:           2020-01-01\nExpires:              2030-01-01\nRegistrar:            Example Registrar ApS\nDNSSEC:               Unsigned delegation\nStatus:               Active\nNameservers\nHostname:             ns1.example.net\nHostname:             ns2.example.net\n');
  assert.strictEqual(dk.registrar, 'Example Registrar ApS');
  assert.strictEqual(dk.expires, '2030-01-01');
  assert.deepStrictEqual(dk.nameservers, ['ns1.example.net', 'ns2.example.net']);
  const com = whois.parse('   Registrar: Example Registrar GmbH\n   Registry Expiry Date: 2031-02-03T04:05:06Z\n   Domain Status: clientTransferProhibited https://icann.org\n   Name Server: NS3.EXAMPLE.NET\n   DNSSEC: unsigned\n');
  assert.strictEqual(com.registrar, 'Example Registrar GmbH');
  assert.deepStrictEqual(com.status, ['clientTransferProhibited']);
  assert.deepStrictEqual(com.nameservers, ['ns3.example.net']);
});

test('SRV targets are read as names', () => {
  const rdata = Buffer.concat([Buffer.from([0, 0, 0, 5, 0x01, 0xbb]), Buffer.from([3]), Buffer.from('dav'), Buffer.from([0])]);
  assert.strictEqual(parseResponse(respond(buildQuery(1, 'example.com', 'SRV'), { answers: [{ type: 33, rdata }] })).answer[0].value, '0 5 443 dav.');
});

// A name server on 127.0.0.1, UDP and TCP on one port.
async function nameserver(onUdp, onTcp) {
  const tcp = net.createServer((sock) => sock.on('data', (d) => onTcp(sock, d)));
  await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
  const { port } = tcp.address();
  const udp = dgram.createSocket('udp4');
  udp.on('message', (q, from) => { const a = onUdp(q); if (a) udp.send(a, from.port, from.address); }); // null: lost
  await new Promise((r) => udp.bind(port, '127.0.0.1', r));
  return { port, close: () => { udp.close(); tcp.close(); } };
}

test('an answer cut short over UDP is asked for again over TCP', async () => {
  const txt = Buffer.concat([Buffer.from([4]), Buffer.from('full')]);
  const ns = await nameserver((q) => respond(q, { flags: 0x8600 }), (sock, d) => { // 0x0200: truncated
    const answer = respond(d.subarray(2), { answers: [{ type: 16, rdata: txt }] });
    const len = Buffer.alloc(2);
    len.writeUInt16BE(answer.length);
    sock.write(Buffer.concat([len, answer.subarray(0, 9)])); // in two pieces, as TCP may
    setTimeout(() => sock.write(answer.subarray(9)), 20);
  });
  try {
    const res = await query('example.com', 'TXT', { server: '127.0.0.1', port: ns.port, recursive: false });
    assert.strictEqual(res.truncated, false);
    assert.deepStrictEqual(res.answer.map((r) => r.value), ['"full"']);
  } finally { ns.close(); }
});

test('an answer that is not DNS is an error, not a crash', async () => {
  const ns = await nameserver((q) => Buffer.concat([q.subarray(0, 4), Buffer.from('ffffffffffffffff', 'hex'), Buffer.from([0xc0])]), () => {});
  try {
    await assert.rejects(query('example.com', 'A', { server: '127.0.0.1', port: ns.port }), /isn't readable DNS/);
  } finally { ns.close(); }
});

test('a lost packet is asked for again; a server that never answers is an error after three tries', async () => {
  let asked = 0;
  let lost = 2;
  const ns = await nameserver((q) => (++asked > lost ? respond(q, { answers: [{ type: 1, rdata: Buffer.from([203, 0, 113, 10]) }] }) : null), () => {});
  const ask = () => query('example.com', 'A', { server: '127.0.0.1', port: ns.port, recursive: false, timeout: 100 });
  try {
    assert.deepStrictEqual((await ask()).answer.map((r) => r.value), ['203.0.113.10']);
    assert.strictEqual(asked, 3);
    lost = Infinity;
    await assert.rejects(ask(), /no answer from 127\.0\.0\.1 \(asked 3 times/);
    assert.strictEqual(asked, 6);
  } finally { ns.close(); }
});
