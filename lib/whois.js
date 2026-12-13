'use strict';
// whois over TCP port 43, so no whois program is needed on Windows or Linux.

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

// The registry's whois server for a TLD, from IANA.
async function registryServer(tld) {
  const known = { dk: 'whois.punktum.dk', com: 'whois.verisign-grs.com', net: 'whois.verisign-grs.com' };
  if (known[tld]) return known[tld];
  const iana = await ask('whois.iana.org', tld);
  const m = iana.match(/^whois:\s*(\S+)/m);
  if (!m) throw new Error(`IANA lists no whois server for .${tld}`);
  return m[1];
}

// The useful fields of a domain's registry record.
async function lookup(domain) {
  domain = domain.toLowerCase().replace(/\.$/, '');
  const tld = domain.split('.').pop();
  const server = await registryServer(tld);
  const question = server === 'whois.punktum.dk' ? `--show-handles ${domain}` : server === 'whois.verisign-grs.com' ? `=${domain}` : domain;
  const raw = await ask(server, question);
  return { server, raw, ...parse(raw) };
}

function parse(raw) {
  const field = (re) => raw.match(re)?.[1]?.trim() ?? null;
  const nameservers = [...raw.matchAll(/^\s*(?:Name Server|Hostname):\s*(\S+)/gim)].map((m) => m[1].toLowerCase());
  return {
    registrar: field(/^\s*Registrar:\s*(.+)$/im),
    expires: field(/^\s*(?:Registry Expiry Date|Expires):\s*(\S+)/im),
    created: field(/^\s*(?:Creation Date|Registered):\s*(\S+)/im),
    dnssec: field(/^\s*DNSSEC:\s*(.+)$/im),
    status: [...raw.matchAll(/^\s*(?:Domain )?Status:\s*(\S+)/gim)].map((m) => m[1]),
    nameservers: [...new Set(nameservers)],
  };
}

module.exports = { lookup, parse };
