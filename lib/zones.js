'use strict';
// Zone files in dns/<zone>.yaml, and the diff between a file and Hetzner.

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const DNS_DIR = path.join(__dirname, '..', 'dns');

// Records hostctl never touches: SOA and apex NS (Hetzner manages them), and ACME challenge
// records (certificate clients such as acme.sh add and remove them).
const isAcme = (name) => name === '_acme-challenge' || name.startsWith('_acme-challenge.');
const isManaged = (r) => r.type === 'SOA' || (r.type === 'NS' && r.name === '@') || isAcme(r.name);

// Anything mail depends on. apply needs --mail to change these.
const isMail = (r) =>
  r.type === 'MX' ||
  (r.type === 'NS') ||
  r.name.includes('_domainkey') ||
  r.name === '_dmarc' || r.name.startsWith('_dmarc.') ||
  (r.type === 'TXT' && r.values.some((v) => /v=spf1|protonmail-verification/i.test(v)));

const key = (r) => `${r.name} ${r.type}`;
const sorted = (values) => [...values].sort();

function zonePath(zone) {
  return path.join(DNS_DIR, `${zone}.yaml`);
}

function listZones() {
  if (!fs.existsSync(DNS_DIR)) return [];
  return fs.readdirSync(DNS_DIR)
    .filter((f) => f.endsWith('.yaml') && !f.startsWith('_'))
    .map((f) => f.slice(0, -5));
}

function loadZone(zone) {
  const doc = YAML.parse(fs.readFileSync(zonePath(zone), 'utf8'));
  if (doc.zone !== zone) throw new Error(`${zonePath(zone)}: zone is "${doc.zone}", expected "${zone}"`);
  if (!['sites', 'home'].includes(doc.project)) throw new Error(`${zone}: project must be "sites" or "home"`);
  const seen = new Set();
  const records = (doc.records || []).map((r) => {
    const rec = { name: String(r.name), type: String(r.type).toUpperCase(), ttl: r.ttl ?? null, values: (r.values || []).map(String) };
    if (!rec.values.length) throw new Error(`${zone}: ${key(rec)} has no values`);
    if (seen.has(key(rec))) throw new Error(`${zone}: ${key(rec)} appears twice; put all values in one entry`);
    seen.add(key(rec));
    return rec;
  });
  return { zone, project: doc.project, ttl: doc.ttl ?? null, records };
}

function saveZone({ zone, project, ttl, records }) {
  fs.mkdirSync(DNS_DIR, { recursive: true });
  const doc = {
    zone,
    project,
    ...(ttl ? { ttl } : {}),
    records: records
      .filter((r) => !isManaged(r))
      .sort((a, b) => (a.name === b.name ? a.type.localeCompare(b.type) : a.name === '@' ? -1 : b.name === '@' ? 1 : a.name.localeCompare(b.name)))
      .map((r) => ({ name: r.name, type: r.type, ...(r.ttl ? { ttl: r.ttl } : {}), values: r.values })),
  };
  fs.writeFileSync(zonePath(zone), YAML.stringify(doc, { lineWidth: 0 }));
}

// Hetzner rrsets -> our record shape.
function fromApi(rrsets) {
  return rrsets.map((s) => ({
    name: s.name,
    type: s.type,
    ttl: s.ttl ?? null,
    values: (s.records || []).map((r) => r.value),
  }));
}

// Diff desired (file) against current (Hetzner). Returns a list of changes.
function diff(desired, current) {
  const want = new Map(desired.filter((r) => !isManaged(r)).map((r) => [key(r), r]));
  const have = new Map(current.filter((r) => !isManaged(r)).map((r) => [key(r), r]));
  const changes = [];

  for (const [k, w] of want) {
    const h = have.get(k);
    if (!h) {
      changes.push({ op: 'create', record: w, mail: isMail(w) });
      continue;
    }
    const valuesDiffer = JSON.stringify(sorted(w.values)) !== JSON.stringify(sorted(h.values));
    const ttlDiffers = (w.ttl ?? null) !== (h.ttl ?? null);
    if (valuesDiffer) changes.push({ op: 'set', record: w, before: h, mail: isMail(w) || isMail(h) });
    if (ttlDiffers) changes.push({ op: 'ttl', record: w, before: h, mail: false });
  }
  for (const [k, h] of have) {
    if (!want.has(k)) changes.push({ op: 'delete', record: h, mail: isMail(h) });
  }
  return changes;
}

function formatChange(c) {
  const r = c.record;
  const tag = c.mail ? ' [MAIL]' : '';
  switch (c.op) {
    case 'create': return `+ ${key(r)} ttl=${r.ttl ?? 'zone'} ${JSON.stringify(r.values)}${tag}`;
    case 'delete': return `- ${key(r)} ${JSON.stringify(r.values)}${tag}`;
    case 'set': return `~ ${key(r)} ${JSON.stringify(c.before.values)} -> ${JSON.stringify(r.values)}${tag}`;
    case 'ttl': return `~ ${key(r)} ttl ${c.before.ttl ?? 'zone'} -> ${r.ttl ?? 'zone'}`;
    default: throw new Error(`unknown op ${c.op}`);
  }
}

module.exports = { listZones, loadZone, saveZone, fromApi, diff, formatChange, isManaged, isMail, isAcme, zonePath };
