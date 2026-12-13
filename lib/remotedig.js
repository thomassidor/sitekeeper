'use strict';
// Authoritative DNS questions asked from the server, with dig over SSH (as deploy). Used where the
// local network intercepts DNS (as some home routers do). All questions go in one SSH session.

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const SAFE = /^[A-Za-z0-9._-]+$/;
const { SSH, OPTS, explain } = require('./ssh');

function serverHost() {
  const doc = YAML.parse(fs.readFileSync(path.join(__dirname, '..', 'server', 'server.yaml'), 'utf8'));
  return `deploy@${doc.ipv4}`;
}

function runScript(script, host = serverHost()) {
  const r = spawnSync(SSH, [...OPTS, host, 'bash -s'], { input: script, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`ssh ${host} failed (exit ${r.status}): ${explain(r.stderr).slice(0, 400)}`);
  return r.stdout;
}

// One dig output (with +comments +answer +authority) -> { rcode, authoritative, answer, authority }.
function parseDig(text) {
  const rcode = text.match(/status: ([A-Z]+)/)?.[1] || 'NOANSWER';
  const flags = text.match(/^;; flags: ([^;]*);/m)?.[1] || '';
  const records = { answer: [], authority: [] };
  let section = null;
  for (const line of text.split('\n')) {
    if (/^;; ANSWER SECTION/.test(line)) section = 'answer';
    else if (/^;; AUTHORITY SECTION/.test(line)) section = 'authority';
    else if (/^;; [A-Z]+ SECTION/.test(line)) section = null;
    if (!section || line.startsWith(';') || !line.trim()) continue;
    const m = line.match(/^(\S+)\s+(\d+)\s+IN\s+(\S+)\s+(.*)$/);
    if (m) records[section].push({ name: m[1].toLowerCase(), ttl: Number(m[2]), type: m[3], value: m[4].trim() });
  }
  return { rcode, authoritative: flags.split(/\s+/).includes('aa'), ...records };
}

// questions: [{ server, name, type }] -> the same order of parseDig results.
function ask(questions, host) {
  if (!questions.length) return [];
  const lines = ['set -u'];
  questions.forEach((q, i) => {
    for (const v of [q.server, q.name, q.type]) if (!SAFE.test(String(v).replace(/\.$/, ''))) throw new Error(`refusing to put "${v}" in a shell command`);
    lines.push(`echo "@@@ ${i}"`, `dig +norec +noall +comments +answer +authority +time=4 +tries=2 @${q.server.replace(/\.$/, '')} ${q.name} ${q.type} 2>&1 || true`);
  });
  const out = runScript(lines.join('\n') + '\n', host);
  const parts = out.split(/^@@@ (\d+)$/m);
  const results = new Array(questions.length);
  for (let i = 1; i < parts.length; i += 2) results[Number(parts[i])] = parseDig(parts[i + 1]);
  return results.map((r, i) => r || { rcode: 'NOANSWER', authoritative: false, answer: [], authority: [], question: questions[i] });
}

// The parent zone's NS and DS for a domain, asked of a registry server from the server.
function delegation(domain, host) {
  const d = domain.replace(/\.$/, '');
  if (!SAFE.test(d)) throw new Error(`bad domain ${domain}`);
  const tld = d.split('.').slice(1).join('.');
  const out = runScript(`set -u
tld_ns=$(dig +short NS ${tld}. | head -n 1)
echo "@@@ server $tld_ns"
echo "@@@ 0"; dig +norec +noall +comments +answer +authority @$tld_ns ${d} NS
echo "@@@ 1"; dig +norec +noall +comments +answer +authority @$tld_ns ${d} DS
`, host);
  const server = out.match(/^@@@ server (\S+)/m)?.[1]?.replace(/\.$/, '') || '?';
  const [, , nsText, , dsText] = out.split(/^@@@ (\d+)$/m);
  const ns = parseDig(nsText || '');
  const ds = parseDig(dsText || '');
  return {
    server,
    rcode: ns.rcode,
    nameservers: [...ns.authority, ...ns.answer].filter((r) => r.type === 'NS').map((r) => r.value.toLowerCase()).sort(),
    ds: ds.answer.filter((r) => r.type === 'DS').map((r) => r.value),
  };
}

module.exports = { ask, delegation, parseDig };
