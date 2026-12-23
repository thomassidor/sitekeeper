'use strict';
// hostctl doctor: checks that every token in .env is set and works, and whether it can write.
// Changes nothing; never prints a token.

const hetzner = require('../hetzner');

// One HETZNER_TOKEN_<PROJECT> per Hetzner project.
const projects = () => Object.keys(process.env).filter((k) => /^HETZNER_TOKEN_[A-Z0-9_]+$/.test(k)).map((k) => k.slice(14).toLowerCase()).sort();

async function checkHetzner(project) {
  try {
    const api = hetzner.forProject(project); // throws for an empty one, as .env.example has it
    const [zones, servers, canWrite] = await Promise.all([
      api.request('GET', '/zones?per_page=50'),
      api.request('GET', '/servers?per_page=50'),
      api.canWrite(),
    ]);
    const access = typeof canWrite === 'string' ? `token works (couldn't tell if it can write: ${canWrite})` : `token works, ${canWrite ? 'read & write' : 'read-only'}`;
    console.log(`  ${project}: ${access}. ${zones.zones.length} zone(s), ${servers.servers.length} server(s)`);
    for (const z of zones.zones) {
      console.log(`    zone ${z.name}: mode=${z.mode} ttl=${z.ttl} delegation=${z.authoritative_nameservers?.delegation_status}`);
    }
    for (const s of servers.servers) {
      const ipv4 = s.public_net?.ipv4?.ip;
      const type = s.server_type;
      console.log(`    server ${s.name} (id ${s.id}): ${type.name}${type.deprecation ? ' [deprecated type]' : ''}, ${type.cores} vCPU/${type.memory} GB/${type.disk} GB, ${s.location?.name || s.datacenter?.location?.name}, ${s.image?.description || 'no image'}, ${ipv4}, ${s.status}, backups ${s.backup_window ? 'on' : 'off'}`);
    }
    if (canWrite === true && servers.servers.length) {
      console.log(`    note: this token can also delete the server(s). ${zones.zones.length ? 'With the zones in a project of their own, a' : 'A'} read-only one is enough for everything but "server apply"`);
    }
  } catch (e) {
    console.log(`  ${project}: FAILED ${e.message}`);
    process.exitCode = 1;
  }
}

module.exports = async function doctor() {
  console.log('.env');
  for (const p of projects()) {
    const name = `HETZNER_TOKEN_${p.toUpperCase()}`;
    console.log(`  ${name}: ${process.env[name] ? 'set' : 'not set'}`);
  }
  if (!projects().length) { console.log('  no HETZNER_TOKEN_<PROJECT> set'); process.exitCode = 1; }
  console.log('\nHetzner');
  for (const p of projects()) await checkHetzner(p);
};
