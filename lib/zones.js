'use strict';
// Zone files in dns/<zone>.yaml, and the diff between a file and Hetzner.

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const { DNS_DIR } = require('./paths');
const { PROJECT } = require('./hetzner');

// Records hostctl never touches: SOA and apex NS (Hetzner manages them), and ACME challenge TXT
// records (certificate clients such as acme.sh add and remove them). Only TXT: a CNAME or NS there lets
// whoever runs its target get certificates for the name, so one the zone file lacks must show in the plan.
const isAcme = (name) => name === '_acme-challenge' || name.startsWith('_acme-challenge.');
const isManaged = (r) => r.type === 'SOA' || (r.type === 'NS' && r.name === '@') || (r.type === 'TXT' && isAcme(r.name));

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
  if (!PROJECT.test(doc.project || '')) throw new Error(`${zone}: project must name a Hetzner project whose token is HETZNER_TOKEN_<PROJECT> in .env (letters, digits and _; got "${doc.project}")`);
  const seen = new Set();
  const records = (doc.records || []).map((r) => {
    const rec = { name: String(r.name), type: String(r.type).toUpperCase(), ttl: r.ttl ?? null, values: (r.values || []).map(String) };
    if (!rec.values.length) throw new Error(`${zone}: ${key(rec)} has no values`);
    if (seen.has(key(rec))) throw new Error(`${zone}: ${key(rec)} appears twice; put all values in one entry`);
    seen.add(key(rec));
    return rec;
  });
  // The DNS standard: a CNAME is the only record of its name, and has one target. The apex always has SOA and
  // NS. Hetzner would refuse it halfway through an apply.
  for (const c of records.filter((r) => r.type === 'CNAME')) {
    if (c.name === '@') throw new Error(`${zone}: @ can't be a CNAME (the apex has SOA and NS records)`);
    if (c.values.length > 1) throw new Error(`${zone}: ${key(c)} has ${c.values.length} values; a CNAME has one`);
    const other = records.find((r) => r !== c && r.name.toLowerCase() === c.name.toLowerCase());
    if (other) throw new Error(`${zone}: ${c.name} has a CNAME and ${other.type === 'CNAME' ? 'another CNAME' : `${other.type} records`}; a CNAME can't share its name`);
  }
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
    if (ttlDiffers) changes.push({ op: 'ttl', record: w, before: h, mail: isMail(w) || isMail(h) });
  }
  for (const [k, h] of have) {
    if (!want.has(k)) changes.push({ op: 'delete', record: h, mail: isMail(h) });
  }
  return changes;
}

// The same for a whole zone, its default TTL included. `file` is from loadZone, `remote` the zone as
// Hetzner has it (null: not there yet), `rrsets` its record sets as listRRSets gives them. The default is
// the TTL of every record without one of its own, so it counts as a mail change when a mail record is among them.
function zoneChanges(file, remote, rrsets) {
  const current = remote ? fromApi(rrsets) : [];
  const changes = diff(file.records, current);
  const mail = [...file.records, ...current].some((r) => r.ttl === null && !isManaged(r) && isMail(r));
  if (remote && file.ttl && file.ttl !== remote.ttl) changes.unshift({ op: 'zone-ttl', ttl: file.ttl, before: remote.ttl, mail });
  return changes;
}

// The order to apply changes in: new records before old ones go. Except where a CNAME takes over a
// name or gives it up: it can't share a name with anything, so there the old records go first.
function applyOrder(changes) {
  const created = changes.filter((c) => c.op === 'create').map((c) => c.record);
  const inTheWay = (c) => c.op === 'delete' && created.some((r) => r.name === c.record.name && (r.type === 'CNAME' || c.record.type === 'CNAME'));
  const order = { 'zone-ttl': 1, create: 2, set: 3, ttl: 4, delete: 5 };
  const rank = (c) => (inTheWay(c) ? 0 : order[c.op]);
  return [...changes].sort((a, b) => rank(a) - rank(b));
}

function formatChange(c) {
  const tag = c.mail ? ' [MAIL]' : '';
  if (c.op === 'zone-ttl') return `~ the zone's default ttl ${c.before} -> ${c.ttl}${tag}`;
  const r = c.record;
  switch (c.op) {
    case 'create': return `+ ${key(r)} ttl=${r.ttl ?? 'zone'} ${JSON.stringify(r.values)}${tag}`;
    case 'delete': return `- ${key(r)} ${JSON.stringify(r.values)}${tag}`;
    case 'set': return `~ ${key(r)} ${JSON.stringify(c.before.values)} -> ${JSON.stringify(r.values)}${tag}`;
    case 'ttl': return `~ ${key(r)} ttl ${c.before.ttl ?? 'zone'} -> ${r.ttl ?? 'zone'}${tag}`;
    default: throw new Error(`unknown op ${c.op}`);
  }
}

module.exports = { listZones, loadZone, saveZone, fromApi, diff, zoneChanges, applyOrder, formatChange, isManaged, isMail, isAcme, zonePath };
