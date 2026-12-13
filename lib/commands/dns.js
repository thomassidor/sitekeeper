'use strict';
// hostctl dns import | pull | plan | apply | verify

const fs = require('node:fs');
const path = require('node:path');
const hetzner = require('../hetzner');
const zones = require('../zones');
const dnswire = require('../dnswire');
const cpanelzone = require('../cpanelzone');
const remotedig = require('../remotedig');

function tokenFor(project) {
  const name = `HETZNER_TOKEN_${project.toUpperCase()}`;
  const token = process.env[name];
  if (!token) throw new Error(`${name} is not set in .env`);
  return token;
}

function apiFor(zoneName, projectHint) {
  let project = projectHint;
  if (!project) {
    if (!fs.existsSync(zones.zonePath(zoneName))) throw new Error(`No dns/${zoneName}.yaml; pass --project sites|home`);
    project = zones.loadZone(zoneName).project;
  }
  return { api: hetzner.client(tokenFor(project)), project };
}

async function pull(zoneName, opts = {}) {
  const { api, project } = apiFor(zoneName, opts.project);
  const zone = await api.getZone(zoneName);
  if (!zone) throw new Error(`${zoneName} does not exist at Hetzner (project ${project})`);
  const records = zones.fromApi(await api.listRRSets(zoneName));
  zones.saveZone({ zone: zoneName, project, ttl: zone.ttl, records });
  console.log(`Wrote dns/${zoneName}.yaml (${records.filter((r) => !zones.isManaged(r)).length} record sets)`);
}

// Writes dns/<zone>.yaml from a Nordicway export. Local only: nothing is sent to Hetzner.
// `dns plan` then shows the zone as new, and `dns apply` creates it.
async function importZone(zoneName, opts) {
  if (!zoneName || !opts.project) throw new Error('usage: hostctl dns import <zone> --project <name> [--from exports/nordicway/<date>]');
  if (!['sites', 'home'].includes(opts.project)) throw new Error('--project must be sites or home');
  const exportsDir = path.join(__dirname, '..', '..', 'exports', 'nordicway');
  const from = opts.from || (fs.existsSync(exportsDir) && fs.readdirSync(exportsDir).sort().pop() && path.join(exportsDir, fs.readdirSync(exportsDir).sort().pop()));
  if (!from) throw new Error('No export found; run "hostctl nordicway export" first, or pass --from');
  const file = path.join(from, 'zones', `${zoneName}.parse_zone.json`);
  if (!fs.existsSync(file)) throw new Error(`${file} does not exist; is ${zoneName} in that export?`);
  if (fs.existsSync(zones.zonePath(zoneName)) && !opts.force) throw new Error(`dns/${zoneName}.yaml exists already; pass --force to overwrite it`);

  const domainsFile = path.join(from, 'domains.json');
  const addons = fs.existsSync(domainsFile) ? JSON.parse(fs.readFileSync(domainsFile, 'utf8')).domains?.addon_domains || [] : [];
  const conv = cpanelzone.convert(zoneName, JSON.parse(fs.readFileSync(file, 'utf8')), { addons: addons.filter((a) => a !== zoneName) });
  zones.saveZone({ zone: zoneName, project: opts.project, ttl: conv.ttl, records: conv.records });
  console.log(`Wrote dns/${zoneName}.yaml from ${path.relative(process.cwd(), file)}: ${conv.records.length} record set(s)`);
  if (conv.cpanelOnly.length) console.log(`  cPanel's own records (kept for now, so verify matches; remove after the hosting move): ${conv.cpanelOnly.join(', ')}`);
  if (conv.skippedAcme.length) console.log(`  Not imported (ACME challenges belong to certificate clients): ${conv.skippedAcme.join(', ')}`);
  for (const w of conv.warnings) console.log(`  warning: ${w}`);
}

async function planZone(zoneName) {
  const desired = zones.loadZone(zoneName);
  const { api } = apiFor(zoneName);
  const remote = await api.getZone(zoneName);
  const current = remote ? zones.fromApi(await api.listRRSets(zoneName)) : [];
  return { desired, remote, changes: zones.diff(desired.records, current) };
}

async function plan(zoneName) {
  const names = zoneName ? [zoneName] : zones.listZones();
  if (!names.length) return console.log('No zones in dns/');
  for (const name of names) {
    const { remote, changes } = await planZone(name);
    console.log(`\n${name}${remote ? '' : ' (zone will be created)'}: ${changes.length ? `${changes.length} change(s)` : 'no changes'}`);
    for (const c of changes) console.log('  ' + zones.formatChange(c));
  }
}

async function apply(zoneName, opts) {
  if (!zoneName) throw new Error('usage: hostctl dns apply <zone> [--mail] --yes');
  const { desired, remote, changes } = await planZone(zoneName);
  console.log(`${zoneName}: ${changes.length ? `${changes.length} change(s)` : 'no changes'}`);
  for (const c of changes) console.log('  ' + zones.formatChange(c));
  if (!changes.length && remote) return;

  if (changes.some((c) => c.mail) && !opts.mail) {
    throw new Error('This plan changes mail-related records. Check them carefully, then re-run with --mail.');
  }
  if (!opts.yes) return console.log('\nDry run. Re-run with --yes to apply.');

  const { api } = apiFor(zoneName);
  if (!remote) {
    await api.createZone(zoneName, { ttl: desired.ttl || undefined });
    console.log(`created zone ${zoneName}`);
  }
  const order = { create: 0, set: 1, ttl: 2, delete: 3 };
  for (const c of [...changes].sort((a, b) => order[a.op] - order[b.op])) {
    const r = c.record;
    if (c.op === 'create') await api.createRRSet(zoneName, r);
    if (c.op === 'set') await api.setRecords(zoneName, r.name, r.type, r.values);
    if (c.op === 'ttl') await api.changeTTL(zoneName, r.name, r.type, r.ttl);
    if (c.op === 'delete') await api.deleteRRSet(zoneName, r.name, r.type);
    console.log('  done ' + zones.formatChange(c));
  }
}

// --- verify: ask two sets of nameservers the same questions ---------------

const RESOLVABLE = new Set(['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'SRV', 'CAA', 'NS']);

// Authoritative questions, asked locally (UDP from this machine) or from the server (dig over
// SSH). Both insist on authoritative answers: a network that intercepts DNS (a firewall answering
// every port-53 question itself) would otherwise answer "old" and "new" from the same cache, and
// verify would always pass.
class NotAuthoritative extends Error {}

const askers = {
  local: {
    label: 'this machine',
    delegation: (zone) => dnswire.delegation(zone),
    async ask(questions) {
      const out = [];
      for (const q of questions) out.push(await dnswire.query(q.name, q.type, { server: q.server, recursive: false }));
      return out;
    },
  },
  server: {
    label: 'the server (dig over SSH)',
    delegation: async (zone) => remotedig.delegation(zone),
    ask: async (questions) => remotedig.ask(questions),
  },
};

// A response -> the sorted values for that name and type, or NotAuthoritative.
function valuesOf(res, q) {
  if (res.rcode === 'NXDOMAIN' && res.authoritative) return [];
  if (res.rcode !== 'NOERROR' || !res.authoritative) {
    throw new NotAuthoritative(`${q.server} gave ${res.rcode}${res.authoritative ? '' : ', not authoritative'} for ${q.name} ${q.type}`);
  }
  const fqdn = `${q.name.toLowerCase().replace(/\.$/, '')}.`;
  return res.answer
    .filter((r) => r.type === q.type && r.name === fqdn)
    .map((r) => (['CNAME', 'NS', 'MX'].includes(q.type) ? r.value.toLowerCase() : r.value))
    .sort();
}

// The record sets (name, type) of a zone in the newest Nordicway export, or null if it has none.
// ACME challenge names are left out, as in the zone files.
function exportedRRSets(zoneName) {
  const dir = path.join(__dirname, '..', '..', 'exports', 'nordicway');
  if (!fs.existsSync(dir)) return null;
  const date = fs.readdirSync(dir).sort().pop();
  const file = date && path.join(dir, date, 'zones', `${zoneName}.parse_zone.json`);
  if (!file || !fs.existsSync(file)) return null;
  const conv = cpanelzone.convert(zoneName, JSON.parse(fs.readFileSync(file, 'utf8')), {});
  return { date, rrsets: conv.records.map((r) => ({ name: r.name, type: r.type })) };
}

async function verifyWith(asker, zoneName, opts) {
  const desired = zones.loadZone(zoneName);
  const { api } = apiFor(zoneName);
  const remote = await api.getZone(zoneName);
  if (!remote) throw new Error(`${zoneName} does not exist at Hetzner yet`);
  const newNs = (remote.authoritative_nameservers?.assigned || []).map((n) => n.replace(/\.$/, ''));
  if (!newNs.length) throw new Error('Hetzner returned no assigned nameservers');

  const parent = await asker.delegation(zoneName).catch((e) => {
    throw new NotAuthoritative(`could not ask the registry for ${zoneName}'s delegation (${e.message})`);
  });
  if (parent.rcode !== 'NOERROR') throw new NotAuthoritative(`the registry server ${parent.server} answered ${parent.rcode}`);
  const oldNs = (opts.against ? opts.against.split(',') : parent.nameservers).map((n) => n.replace(/\.$/, ''));
  console.log(`${zoneName}, asked from ${asker.label}`);
  console.log(`  old: ${oldNs.join(', ')}\n  new: ${newNs.join(', ')}`);
  console.log(`  DS at the registry: ${parent.ds.length ? parent.ds.join(', ') : 'none'}`);

  // Every record set in dns/<zone>.yaml, plus every one in the newest Nordicway export that the
  // file lacks: a record left out of the file would otherwise vanish at the switch unnoticed.
  const fromExport = exportedRRSets(zoneName);
  const wanted = desired.records.map((r) => ({ name: r.name, type: r.type }));
  const seen = new Set(wanted.map((r) => `${r.name} ${r.type}`));
  const extra = (fromExport?.rrsets || []).filter((r) => !seen.has(`${r.name} ${r.type}`));
  const checks = [];
  for (const r of [...wanted, ...extra]) {
    if (!RESOLVABLE.has(r.type)) { console.log(`  skip ${r.name} ${r.type} (not checkable here)`); continue; }
    const name = r.name === '@' ? zoneName : `${r.name}.${zoneName}`;
    checks.push({ r, name, old: oldNs.map((server) => ({ server, name, type: r.type })), new: newNs.map((server) => ({ server, name, type: r.type })) });
  }
  if (fromExport) {
    console.log(`  Nordicway export ${fromExport.date}: ${fromExport.rrsets.length} record set(s), ${extra.length} not in dns/${zoneName}.yaml${extra.length ? ` (asked too: ${extra.map((r) => `${r.name} ${r.type}`).join(', ')})` : ''}`);
  }
  const questions = checks.flatMap((c) => [...c.old, ...c.new]);
  const responses = await asker.ask(questions);
  const answerFor = new Map(questions.map((q, i) => [q, responses[i]]));
  const setAnswer = (qs) => {
    const each = qs.map((q) => JSON.stringify(valuesOf(answerFor.get(q), q)));
    return new Set(each).size > 1 ? [`DISAGREE ${each.join(' vs ')}`] : JSON.parse(each[0]);
  };

  let differences = 0;
  if (parent.ds.length) {
    differences++;
    console.log('  DS records exist at the registry, and Hetzner does not sign zones: remove them before switching.');
  }
  for (const c of checks) {
    const [a, b] = [setAnswer(c.old), setAnswer(c.new)];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    differences++;
    console.log(`  DIFF ${c.r.name} ${c.r.type}\n    old: ${JSON.stringify(a)}\n    new: ${JSON.stringify(b)}`);
  }
  console.log(`  ${checks.length} record set(s) compared on ${oldNs.length} old and ${newNs.length} new nameservers (${questions.length} questions)`);
  console.log(differences ? `  ${differences} difference(s). Do not switch nameservers.` : '  No differences. Safe to switch nameservers.');
  if (differences) process.exitCode = 1;
  return differences;
}

// --via local|server; by default local first, then the server if this network intercepts DNS.
async function verify(zoneName, opts = {}) {
  if (!zoneName) throw new Error('usage: hostctl dns verify <zone> [--via local|server] [--against ns1,ns2]');
  const via = opts.via || 'auto';
  if (via !== 'auto') {
    if (!askers[via]) throw new Error('--via must be local or server');
    return verifyWith(askers[via], zoneName, opts);
  }
  try {
    return await verifyWith(askers.local, zoneName, opts);
  } catch (e) {
    if (!(e instanceof NotAuthoritative)) throw e;
    console.log(`  (${e.message}: this network intercepts DNS, so asking from the server instead)\n`);
    return verifyWith(askers.server, zoneName, opts);
  }
}

async function verifyOrExplain(zoneName, opts) {
  const names = zoneName ? [zoneName] : zones.listZones();
  for (const name of names) {
    try {
      await verify(name, opts);
    } catch (e) {
      if (!(e instanceof NotAuthoritative)) throw e;
      process.exitCode = 1;
      console.log(`${name}: ${e.message}.\n  Nothing was compared: do not switch nameservers on this basis.`);
    }
    if (names.length > 1) console.log();
  }
}

// --- lookup / delegation: read-only questions, no dig needed -------------

async function lookup(name, type = 'A', opts = {}) {
  if (!name) throw new Error('usage: hostctl dns lookup <name> [type] [--server host|ip] [--norec]');
  const server = opts.server || '1.1.1.1';
  const res = await dnswire.query(name, type.toUpperCase(), { server, recursive: !opts.norec });
  console.log(`${name} ${type.toUpperCase()} @${server}: ${res.rcode}${res.authoritative ? ' (authoritative)' : ''}${res.truncated ? ' (truncated)' : ''}`);
  for (const [section, records] of [['answer', res.answer], ['authority', res.authority], ['additional', res.additional]]) {
    for (const r of records) console.log(`  ${section.padEnd(10)} ${r.name} ${r.ttl} ${r.type} ${r.value}`);
  }
}

async function delegation(domain) {
  if (!domain) throw new Error('usage: hostctl dns delegation <domain>');
  let d = await dnswire.delegation(domain).catch((e) => ({ rcode: e.message }));
  let via = '';
  if (d.rcode !== 'NOERROR') {
    // Some networks intercept DNS and refuse questions to authoritative servers.
    console.log(`(the registry answered ${d.rcode} from here, so asking from the server instead)`);
    d = require('../remotedig').delegation(domain);
    via = ', asked from the server';
  }
  console.log(`${domain} at the registry (${d.server}${via}): ${d.rcode}`);
  console.log(`  NS: ${d.nameservers.join(', ') || '(none)'}`);
  console.log(`  DS: ${d.ds.join(', ') || '(none, unsigned)'}`);
}

module.exports = async function dns([sub, zone, extra], opts) {
  switch (sub) {
    case 'import': return importZone(zone, opts);
    case 'pull': return pull(zone, opts);
    case 'plan': return plan(zone);
    case 'apply': return apply(zone, opts);
    case 'verify': return verifyOrExplain(zone, opts);
    case 'lookup': return lookup(zone, extra, opts);
    case 'delegation': return delegation(zone);
    default: throw new Error('usage: hostctl dns import|pull|plan|apply|verify|lookup|delegation ...');
  }
};
