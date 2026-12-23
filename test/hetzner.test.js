'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { client } = require('../lib/hetzner');
const doctor = require('../lib/commands/doctor');

const answer = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const refused = answer(401, { error: { code: 'unauthorized', message: 'not allowed because token is readonly' } });
const invalid = answer(422, { error: { code: 'invalid_input', message: 'invalid input in field name' } });

test('canWrite: asks for a zone without a name, and reads the refusal', async () => {
  const asked = [];
  const ask = (res) => client('t', { fetchImpl: async (url, o) => { asked.push([o.method, url, o.body]); return res; } }).canWrite();
  assert.strictEqual(await ask(invalid), true);
  assert.strictEqual(await ask(refused), false);
  assert.match(await ask(answer(401, { error: { message: 'unable to authenticate' } })), /401: unable to authenticate/);
  assert.match(await ask(answer(503, {})), /503/);
  assert.deepStrictEqual(asked[0], ['POST', 'https://api.hetzner.cloud/v1/zones', '{}']);
});

test('a write refused for a read-only token says what it needs, another refusal does not', async () => {
  const api = client('t', { fetchImpl: async () => refused });
  await assert.rejects(api.changeZoneTTL('example.com', 60), /401.*token that can write/);
  const wrong = client('t', { fetchImpl: async () => answer(401, { error: { message: 'unable to authenticate' } }) });
  await assert.rejects(wrong.changeZoneTTL('example.com', 60), (e) => /401/.test(e.message) && !/can write/.test(e.message));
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
