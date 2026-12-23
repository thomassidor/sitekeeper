'use strict';
// hostctl check: the whole configuration, locally (no network): server.yaml, every zone file, every
// site (its Caddy config, live and in preview, through sitekeeper-caddy's own check when bash is
// there) and every app. Exit 1 on the first thing that's wrong. A configuration repo's tests.

const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { SERVER_CODE } = require('../paths');

module.exports = function check() {
  const n = { zones: 0, sites: 0, apps: 0 };
  const server = require('./server');
  const srv = server.loadServer();
  console.log('server.yaml: fine');
  // Valid, but not filled in yet: said, not refused, so a configuration can be checked while it's being made.
  const missing = [
    server.isExample(srv) && "server/server.yaml still describes the example's server",
    !server.publicKeys('authorized_keys').length && 'server/authorized_keys has no key for deploy (hostctl)',
    !server.publicKeys('authorized_keys.admin').length && 'server/authorized_keys.admin has no key of your own',
    !server.isExample(srv) && !server.pinned(srv.ipv4) && `server/known_hosts has no host key for ${srv.ipv4}`,
  ].filter(Boolean);
  for (const m of missing) console.log(`  not set up yet: ${m}`);
  if (missing.length) console.log('  hostctl setup takes you through it.');
  const zones = require('../zones');
  for (const z of zones.listZones()) { zones.loadZone(z); n.zones++; }
  const apps = require('../apps');
  for (const a of apps.listApps()) { apps.loadApp(a); n.apps++; }
  const sites = require('../sites');
  const helper = path.join(SERVER_CODE, 'sbin', 'sitekeeper-caddy');
  const bash = spawnSync('bash', ['-c', 'true']).status === 0;
  for (const d of sites.listSites()) {
    for (const live of [true, false]) {
      const config = sites.caddyConfig({ ...sites.loadSite(d), live });
      if (!bash) continue;
      const r = spawnSync('bash', [helper, 'check', d], { input: config, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`${d} (${live ? 'live' : 'preview'}): sitekeeper-caddy refuses its config: ${(r.stderr || r.stdout).trim()}`);
    }
    n.sites++;
  }
  console.log(`${n.zones} zone(s), ${n.sites} site(s)${bash ? '' : ' (no bash here, so not through sitekeeper-caddy)'}, ${n.apps} app(s): fine`);
};
