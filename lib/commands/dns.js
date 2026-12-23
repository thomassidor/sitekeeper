'use strict';
// hostctl dns add | pull | plan | apply | verify | lookup | delegation

const fs = require('node:fs');
const hetzner = require('../hetzner');
const zones = require('../zones');
const dnswire = require('../dnswire');
const remotedig = require('../remotedig');
const { DOMAIN } = require('../sites');

function apiFor(zoneName, projectHint) {
  let project = projectHint;
  if (!project) {
    if (!fs.existsSync(zones.zonePath(zoneName))) throw new Error(`No dns/${zoneName}.yaml; pass --project <name>`);
    project = zones.loadZone(zoneName).project;
  }
  return { api: hetzner.forProject(project), project };
}

// --- add: a zone file to start from -----------------------------------------

// Names worth asking about: nobody can list a zone from outside, so these are guesses at what mail and the
// usual services use. What a domain has beyond them has to be added by hand.
const DKIM = ['default', 'dkim', 'fm1', 'fm2', 'fm3', 'google', 'k1', 'k2', 'k3', 'mail', 'protonmail', 'protonmail2', 'protonmail3', 's1', 's2', 'selector1', 'selector2'];
const USUAL = [
  ...['MX', 'TXT', 'CAA'].map((type) => ['@', type]),
  ['_dmarc', 'CNAME'], ['_dmarc', 'TXT'],
  ...DKIM.flatMap((s) => [[`${s}._domainkey`, 'CNAME'], [`${s}._domainkey`, 'TXT']]),
  ...['autoconfig', 'autodiscover', 'ftp', 'imap', 'mail', 'pop', 'smtp', 'webmail'].flatMap((n) => ['CNAME', 'A', 'AAAA'].map((t) => [n, t])),
];

// The records a domain visibly has now -> our record shape, plus where its @ and www go today.
async function visibleRecords(domain) {
  // The questions that got no proper answer: "couldn't tell" must not pass for "has none".
  const failed = [];
  const values = async (name, type) => {
    const fqdn = `${name === '@' ? '' : `${name}.`}${domain}`;
    const res = await dnswire.query(fqdn, type, { tries: 2, timeout: 3000 }).catch((e) => ({ rcode: e.message }));
    if (!['NOERROR', 'NXDOMAIN'].includes(res.rcode)) { failed.push(`${name} ${type} (${res.rcode})`); return []; }
    return res.answer.filter((r) => r.type === type && r.name === `${fqdn}.`).map((r) => r.value);
  };
  const site = [];
  await values('@', 'MX');
  if (failed.length) return { site, records: [], failed }; // no DNS here, or none for this domain: don't try 60 more
  for (const [name, type] of [['@', 'A'], ['@', 'AAAA'], ['www', 'CNAME'], ['www', 'A'], ['www', 'AAAA']]) {
    const v = await values(name, type);
    if (v.length) site.push({ name, type, ttl: null, values: v });
  }
  // A wildcard answers for every guess, so it's one record and the guesses that say the same aren't.
  const odd = `sitekeeper-${Math.random().toString(36).slice(2, 10)}`;
  const records = [];
  const wild = {};
  for (const type of ['CNAME', 'A', 'AAAA', 'TXT']) {
    wild[type] = JSON.stringify((await values(odd, type)).sort());
    if (wild[type] !== '[]') records.push({ name: '*', type, ttl: null, values: JSON.parse(wild[type]) });
  }
  const answers = await Promise.all(USUAL.map(([name, type]) => values(name, type)));
  USUAL.forEach(([name, type], i) => {
    const v = answers[i];
    if (!v.length || (name !== '@' && JSON.stringify([...v].sort()) === wild[type])) return;
    if (records.some((r) => r.name === name && r.type === 'CNAME')) return; // a CNAME's target answered for it
    records.push({ name, type, ttl: null, values: v });
  });
  return { site, records, failed };
}

// Which Hetzner project has this zone already: { project, zone }, or null. Asks with every token in .env, the
// likely ones first; a token that doesn't work can't say, and doctor tells about it.
async function whereIs(zoneName, first = []) {
  const all = Object.keys(process.env).filter((k) => /^HETZNER_TOKEN_[A-Z0-9_]+$/.test(k) && process.env[k]).map((k) => k.slice(14).toLowerCase());
  for (const project of new Set([...first, ...all])) {
    const zone = await hetzner.forProject(project).getZone(zoneName).catch((e) => { if (e.status === 401) return null; throw e; });
    if (zone) return { project, zone };
  }
  return null;
}

// Writes dns/<zone>.yaml: @ and www at the server in server.yaml, plus what the domain has already (from
// Hetzner if the zone is there, otherwise what can be seen from outside).
async function add(zoneName, opts = {}) {
  if (!zoneName || !DOMAIN.test(zoneName)) throw new Error('usage: hostctl dns add <domain>, with a domain you own, like example.com');
  if (fs.existsSync(zones.zonePath(zoneName))) throw new Error(`dns/${zoneName}.yaml exists already`);
  const srv = require('./server').ownServer();
  const there = opts.project ? null : await whereIs(zoneName, [srv.project]);
  // A new zone goes with the others, away from the server, if there is a token for that (docs/setup-by-hand.md).
  const project = opts.project || there?.project || (process.env.HETZNER_TOKEN_DNS ? 'dns' : srv.project);
  const api = hetzner.forProject(project);
  const remote = there?.zone || await api.getZone(zoneName);
  let found = { site: [], records: [], failed: [] };
  if (remote) {
    for (const r of zones.fromApi(await api.listRRSets(zoneName))) {
      if (['@', 'www'].includes(r.name) && ['A', 'AAAA', 'CNAME'].includes(r.type)) found.site.push(r);
      else if (!zones.isManaged(r)) found.records.push(r);
    }
  } else {
    found = await visibleRecords(zoneName);
  }
  // A CNAME can't share its name, so next to other records (a site verification, say) www gets addresses.
  const here = (name) => [{ name, type: 'A', values: [srv.ipv4] }, ...(srv.ipv6 ? [{ name, type: 'AAAA', values: [srv.ipv6] }] : [])];
  const records = [
    ...here('@'),
    ...(found.records.some((r) => r.name === 'www') ? here('www') : [{ name: 'www', type: 'CNAME', values: [`${zoneName}.`] }]),
    ...found.records,
  ];
  zones.saveZone({ zone: zoneName, project, ttl: remote?.ttl || 3600, records });
  const file = zones.zonePath(zoneName);
  fs.writeFileSync(file, `# ${zoneName}'s DNS records. See what a change does with: hostctl dns plan ${zoneName}\n${fs.readFileSync(file, 'utf8')}`);
  const list = (rs) => rs.map((r) => `  ${r.name} ${r.type} ${r.values.join(', ')}`).join('\n');
  console.log(`Wrote dns/${zoneName}.yaml: ${zoneName} and www.${zoneName} go to your server, ${srv.ipv4}.`);
  if (found.site.length) console.log(`They go somewhere else today, and this replaces that:\n${list(found.site)}`);
  if (found.records.length) console.log(`Kept from what the domain has now:\n${list(found.records)}`);
  const caa = found.records.find((r) => r.type === 'CAA' && r.name === '@');
  if (caa && !caa.values.some((v) => /issue "letsencrypt\.org/.test(v))) console.log(`Its CAA record doesn't allow Let's Encrypt, which Caddy gets certificates from: add '0 issue "letsencrypt.org"' to it.`);
  const failed = found.failed || [];
  if (failed.length) console.log(`Couldn't look up: ${failed.join(', ')}. What the domain has there is NOT in the file.`);
  const inUse = found.site.length + found.records.length > 0;
  if (!remote && (inUse || failed.length)) {
    console.log(`
${!failed.length ? 'This domain is in use, and nobody can see all of its records from outside.' : 'If this domain is in use already, its records have to be in the file too.'} Compare the file with the list at the
company that runs its DNS now, and add what's missing: whatever isn't in it (mail, other subdomains) stops
working when you switch nameservers.`);
  }
  return { remote: !!remote, inUse };
}

async function pull(zoneName, opts) {
  const { api, project } = apiFor(zoneName, opts.project);
  const zone = await api.getZone(zoneName);
  if (!zone) throw new Error(`${zoneName} does not exist at Hetzner (project ${project})`);
  const records = zones.fromApi(await api.listRRSets(zoneName));
  zones.saveZone({ zone: zoneName, project, ttl: zone.ttl, records });
  console.log(`Wrote dns/${zoneName}.yaml (${records.filter((r) => !zones.isManaged(r)).length} record sets)`);
}

async function planZone(zoneName) {
  const desired = zones.loadZone(zoneName);
  const { api } = apiFor(zoneName);
  const remote = await api.getZone(zoneName);
  return { desired, remote, changes: zones.zoneChanges(desired, remote, remote ? await api.listRRSets(zoneName) : []) };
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
  await applyChanges(zoneName, { desired, remote, changes });
}

// What planZone returned, made so.
async function applyChanges(zoneName, { desired, remote, changes }) {
  const { api } = apiFor(zoneName);
  if (!remote) {
    await api.createZone(zoneName, { ttl: desired.ttl || undefined });
    console.log(`created zone ${zoneName}`);
  }
  for (const c of zones.applyOrder(changes)) {
    const r = c.record;
    if (c.op === 'zone-ttl') await api.changeZoneTTL(zoneName, c.ttl);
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
  if (res.truncated) throw new NotAuthoritative(`${q.server} gave a truncated answer for ${q.name} ${q.type}`);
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

  // Every record set in dns/<zone>.yaml. One the file lacks isn't asked about, so it has to be complete.
  const checks = [];
  for (const r of desired.records) {
    if (!RESOLVABLE.has(r.type)) { console.log(`  skip ${r.name} ${r.type} (not checkable here)`); continue; }
    const name = r.name === '@' ? zoneName : `${r.name}.${zoneName}`;
    checks.push({ r, name, old: oldNs.map((server) => ({ server, name, type: r.type })), new: newNs.map((server) => ({ server, name, type: r.type })) });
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
}

// --via local|server; by default local first, then the server if this network intercepts DNS.
async function verify(zoneName, opts) {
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

async function lookup(name, type = 'A', opts) {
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
    d = remotedig.delegation(domain);
    via = ', asked from the server';
  }
  console.log(`${domain} at the registry (${d.server}${via}): ${d.rcode}`);
  console.log(`  NS: ${d.nameservers.join(', ') || '(none)'}`);
  console.log(`  DS: ${d.ds.join(', ') || '(none, unsigned)'}`);
}

module.exports = async function dns([sub, zone, extra], opts) {
  switch (sub) {
    case 'add': await add(zone, opts); return console.log(`\nNext: hostctl dns plan ${zone}`);
    case 'pull': return pull(zone, opts);
    case 'plan': return plan(zone);
    case 'apply': return apply(zone, opts);
    case 'verify': return verifyOrExplain(zone, opts);
    case 'lookup': return lookup(zone, extra, opts);
    case 'delegation': return delegation(zone);
    default: throw new Error('usage: hostctl dns add|pull|plan|apply|verify|lookup|delegation ...');
  }
};

Object.assign(module.exports, { add, whereIs, planZone, applyChanges });
