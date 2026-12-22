'use strict';
// hostctl doctor: checks that every token in .env is set and works. Read-only; never prints a token.

const hetzner = require('../hetzner');
const cpanel = require('../cpanel');

// One HETZNER_TOKEN_<PROJECT> per Hetzner project; the cPanel ones only for `nordicway export`.
const projects = () => Object.keys(process.env).filter((k) => /^HETZNER_TOKEN_[A-Z0-9_]+$/.test(k)).map((k) => k.slice(14).toLowerCase()).sort();
const VARS = ['CPANEL_HOST', 'CPANEL_USER', 'CPANEL_TOKEN'];

const isSet = (v) => (process.env[v] ? 'set' : 'not set');

async function checkHetzner(project) {
  try {
    const api = hetzner.forProject(project); // throws for an empty one, as .env.example has it
    const [zones, servers] = await Promise.all([
      api.request('GET', '/zones?per_page=50'),
      api.request('GET', '/servers?per_page=50'),
    ]);
    console.log(`  ${project}: token works. ${zones.zones.length} zone(s), ${servers.servers.length} server(s)`);
    for (const z of zones.zones) {
      console.log(`    zone ${z.name}: mode=${z.mode} ttl=${z.ttl} delegation=${z.authoritative_nameservers?.delegation_status}`);
    }
    for (const s of servers.servers) {
      const ipv4 = s.public_net?.ipv4?.ip;
      const type = s.server_type;
      console.log(`    server ${s.name} (id ${s.id}): ${type.name}${type.deprecation ? ' [deprecated type]' : ''}, ${type.cores} vCPU/${type.memory} GB/${type.disk} GB, ${s.location?.name || s.datacenter?.location?.name}, ${s.image?.description || 'no image'}, ${ipv4}, ${s.status}, backups ${s.backup_window ? 'on' : 'off'}`);
    }
  } catch (e) {
    console.log(`  ${project}: FAILED ${e.message}`);
    process.exitCode = 1;
  }
}

async function checkCpanel() {
  if (!cpanel.configured()) return console.log('  cpanel: not configured');
  try {
    const api = cpanel.fromEnv();
    const d = await api.uapi('DomainInfo', 'list_domains');
    const all = [d.main_domain, ...(d.addon_domains || []), ...(d.parked_domains || []), ...(d.sub_domains || [])];
    console.log(`  cpanel: token works. main ${d.main_domain}; addon ${(d.addon_domains || []).join(', ') || '-'}; parked ${(d.parked_domains || []).join(', ') || '-'}; ${all.length} domain(s) in total`);
  } catch (e) {
    console.log(`  cpanel: FAILED ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = async function doctor() {
  console.log('.env');
  for (const p of projects()) console.log(`  HETZNER_TOKEN_${p.toUpperCase()}: ${isSet(`HETZNER_TOKEN_${p.toUpperCase()}`)}`);
  if (!projects().length) { console.log('  no HETZNER_TOKEN_<PROJECT> set'); process.exitCode = 1; }
  for (const v of VARS) console.log(`  ${v}: ${isSet(v)}`);
  console.log('\nHetzner');
  for (const p of projects()) await checkHetzner(p);
  console.log('\ncPanel');
  await checkCpanel();
};
