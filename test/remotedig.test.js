'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { parseDig } = require('../lib/remotedig');

const sample = `;; Got answer:
;; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 61250
;; flags: qr aa; QUERY: 1, ANSWER: 2, AUTHORITY: 1, ADDITIONAL: 1

;; OPT PSEUDOSECTION:
; EDNS: version: 0, flags:; udp: 1232
;; ANSWER SECTION:
Example.com.	3600	IN	MX	10 mail.protonmail.ch.
example.com.	3600	IN	MX	20 mailsec.protonmail.ch.

;; AUTHORITY SECTION:
example.com.	3600	IN	NS	hydrogen.ns.hetzner.com.
`;

test('parses status, the aa flag and both sections', () => {
  const r = parseDig(sample);
  assert.strictEqual(r.rcode, 'NOERROR');
  assert.strictEqual(r.authoritative, true);
  assert.deepStrictEqual(r.answer.map((a) => `${a.name} ${a.type} ${a.value}`), ['example.com. MX 10 mail.protonmail.ch.', 'example.com. MX 20 mailsec.protonmail.ch.']);
  assert.deepStrictEqual(r.authority.map((a) => a.value), ['hydrogen.ns.hetzner.com.']);
});

test('a refused, non-authoritative answer', () => {
  const r = parseDig(';; ->>HEADER<<- opcode: QUERY, status: REFUSED, id: 1\n;; flags: qr; QUERY: 1, ANSWER: 0, AUTHORITY: 0, ADDITIONAL: 1\n');
  assert.strictEqual(r.rcode, 'REFUSED');
  assert.strictEqual(r.authoritative, false);
});

test('a timeout has no status and is not authoritative', () => {
  const r = parseDig(';; communications error to 192.0.2.1#53: timed out\n');
  assert.strictEqual(r.rcode, 'NOANSWER');
  assert.strictEqual(r.authoritative, false);
});
