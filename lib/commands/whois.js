'use strict';
// hostctl whois <domain> [--raw]

const whois = require('../whois');

module.exports = async function ([domain], opts) {
  if (!domain) throw new Error('usage: hostctl whois <domain> [--raw]');
  const w = await whois.lookup(domain);
  if (opts.raw) return console.log(w.raw);
  console.log(`${domain} (${w.server})`);
  console.log(`  registrar:   ${w.registrar ?? '?'}`);
  console.log(`  created:     ${w.created ?? '?'}`);
  console.log(`  expires:     ${w.expires ?? '?'}`);
  console.log(`  status:      ${w.status.join(', ') || '?'}`);
  console.log(`  dnssec:      ${w.dnssec ?? '?'}`);
  console.log(`  nameservers: ${w.nameservers.join(', ') || '?'}`);
};
