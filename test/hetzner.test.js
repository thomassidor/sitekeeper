'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { client } = require('../lib/hetzner');
const doctor = require('../lib/commands/doctor');

const answer = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const refused = answer(403, { error: { code: 'forbidden', message: 'insufficient permissions' } });
const invalid = answer(422, { error: { code: 'invalid_input', message: 'invalid input in field name' } });

test('canWrite: asks for a zone without a name, and reads the refusal', async () => {
  const asked = [];
  const ask = (res) => client('t', { fetchImpl: async (url, o) => { asked.push([o.method, url, o.body]); return res; } }).canWrite();
  assert.strictEqual(await ask(invalid), true);
  assert.strictEqual(await ask(refused), false);
  assert.strictEqual(await ask(answer(503, {})), null);
  assert.deepStrictEqual(asked[0], ['POST', 'https://api.hetzner.cloud/v1/zones', '{}']);
});

test('a refused write names the read-only token as the likely reason, a refused read does not', async () => {
  const api = client('t', { fetchImpl: async () => refused });
  await assert.rejects(api.changeZoneTTL('example.com', 60), /403.*read-only/);
  await assert.rejects(api.getZone('example.com'), (e) => /403/.test(e.message) && !/read-only/.test(e.message));
});

// doctor against a made-up project, with nothing but its token in the environment.
async function run({ post, zones = [], servers = [] }) {
  const saved = { env: process.env, fetch: globalThis.fetch, log: console.log, exitCode: process.exitCode };
  const lines = [];
  process.env = { HETZNER_TOKEN_DEMO: 'sesame' };
  globalThis.fetch = async (url, o) => (o.method === 'POST' ? post : answer(200, url.includes('/zones') ? { zones } : { servers }));
  console.log = (s) => lines.push(s);
  try { await doctor(); } finally {
    process.env = saved.env; globalThis.fetch = saved.fetch; console.log = saved.log; process.exitCode = saved.exitCode;
  }
  const out = lines.join('\n');
  assert.ok(!out.includes('sesame'));
  return out;
}

test('doctor says whether a token can write, and notes one that reaches a server', async () => {
  const zones = [{ name: 'example.com', mode: 'primary', ttl: 3600 }];
  const servers = [{ id: 1, name: 'web', status: 'running', server_type: { name: 'cx23', cores: 2, memory: 4, disk: 40 } }];
  assert.match(await run({ post: invalid, zones, servers }), /read & write\. 1 zone[^]*note: .*project of their own/);
  assert.match(await run({ post: invalid, servers }), /note: .*server\(s\)\. A read-only/);
  assert.doesNotMatch(await run({ post: invalid, zones }), /note:/);
  const readOnly = await run({ post: refused, servers });
  assert.match(readOnly, /token works, read-only/);
  assert.doesNotMatch(readOnly, /note:/);
});
