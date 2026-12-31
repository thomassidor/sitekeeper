'use strict';
// whois over TCP port 43, so no whois program is needed on Windows or Linux. A registry without a whois server
// is asked over RDAP, its successor (JSON over https).

const net = require('node:net');

function ask(server, question, timeout = 10000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const sock = net.connect(43, server, () => sock.write(`${question}\r\n`));
    sock.setTimeout(timeout, () => sock.destroy(new Error(`whois ${server} timed out`)));
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    sock.on('error', reject);
  });
}

// The registry's whois server for a TLD, from IANA; null if it has none.
async function registryServer(tld) {
  const known = { dk: 'whois.punktum.dk', com: 'whois.verisign-grs.com', net: 'whois.verisign-grs.com' };
  if (known[tld]) return known[tld];
  const iana = await ask('whois.iana.org', tld);
  return iana.match(/^whois:[ \t]*(\S+)/m)?.[1] ?? null;
}

async function json(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`${url} answered ${res.status}`);
  return res.json();
}

// The registry's RDAP server for a TLD, from IANA's list ([[tlds, urls], ...]).
async function rdap(domain, tld) {
  const { services } = await json('https://data.iana.org/rdap/dns.json');
  const base = services.find(([tlds]) => tlds.includes(tld))?.[1].find((u) => u.startsWith('https:'));
  if (!base) throw new Error(`.${tld}'s registry has neither a whois nor an RDAP server`);
  const doc = await json(`${base.replace(/\/?$/, '/')}domain/${domain}`);
  return { server: new URL(base).hostname, raw: JSON.stringify(doc, null, 2), ...parseRdap(doc) };
}

// The useful fields of a domain's registry record.
async function lookup(domain) {
  domain = domain.toLowerCase().replace(/\.$/, '');
  const tld = domain.split('.').pop();
  const server = await registryServer(tld);
  if (!server) return rdap(domain, tld);
  const question = server === 'whois.punktum.dk' ? `--show-handles ${domain}` : server === 'whois.verisign-grs.com' ? `=${domain}` : domain;
  const raw = await ask(server, question);
  return { server, raw, ...parse(raw) };
}

// Some registries write a day as 15.8.2029 or 2027.03.10: as 2029-08-15 and 2027-03-10, which Date reads.
function isoDay(v) {
  const [, d, m, y] = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(v || '') || [];
  if (y) return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  return v && v.replace(/^(\d{4})\.(\d{2})\.(\d{2})$/, '$1-$2-$3');
}

// Every registry has its own words for these. What isn't there is null, or an empty list. Nameservers only where
// each has a line "name: value": the others are better asked of DNS (lib/commands/health.js does).
function parse(raw) {
  const field = (re) => raw.match(re)?.[1]?.trim() ?? null;
  const nameservers = [...raw.matchAll(/^\s*(?:Name Server|Hostname|nserver)[ .]*:\s*(\S+)/gim)].map((m) => m[1].toLowerCase());
  return {
    registrar: field(/^\s*Registrar:\s*(.+)$/im),
    expires: isoDay(field(/^\s*(?:Registry Expiry Date|Expiry Date|Expire Date|Expires|Expire|Renewal Date)[ .]*:[ \t]*(\d\S*)/im)),
    created: field(/^\s*(?:Creation Date|Registered):\s*(\S+)/im),
    dnssec: field(/^\s*DNSSEC[ .]*:[ \t]*(\S.*)$/im),
    status: [...raw.matchAll(/^\s*(?:Domain )?Status:\s*(\S+)/gim)].map((m) => m[1]),
    nameservers: [...new Set(nameservers)],
  };
}

// The same from an RDAP answer.
function parseRdap(doc) {
  const event = (action) => (doc.events || []).find((e) => e.eventAction === action)?.eventDate ?? null;
  const registrar = (doc.entities || []).find((e) => (e.roles || []).includes('registrar'));
  const signed = doc.secureDNS?.delegationSigned;
  return {
    registrar: registrar?.vcardArray?.[1]?.find(([k]) => k === 'fn')?.[3] ?? null,
    expires: event('expiration'),
    created: event('registration'),
    dnssec: signed === undefined ? null : signed ? 'signed' : 'unsigned',
    status: (doc.status || []).map((s) => s.replace(/ /g, '')), // "client hold", as whois writes clientHold
    nameservers: [...new Set((doc.nameservers || []).map((n) => String(n.ldhName).toLowerCase().replace(/\.$/, '')))],
  };
}

module.exports = { lookup, parse, parseRdap };
