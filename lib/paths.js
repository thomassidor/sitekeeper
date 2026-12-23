'use strict';
// Where hostctl finds things. The code is this repo. The configuration (dns/, sites/, server/'s
// server.yaml, keys, pinned host keys and apps/, .env, exports/) is in SITEKEEPER_ROOT: by default this
// repo too, or a repo of your own that holds only configuration and has this one as a submodule (its
// bin/hostctl sets SITEKEEPER_ROOT and runs this one; see the README).

const path = require('node:path');

const CODE = path.join(__dirname, '..');
const ROOT = process.env.SITEKEEPER_ROOT ? path.resolve(process.env.SITEKEEPER_ROOT) : CODE;

module.exports = {
  CODE,
  ROOT,
  DNS_DIR: path.join(ROOT, 'dns'),
  SITES_DIR: path.join(ROOT, 'sites'),
  // server/ in the code: bootstrap.sh and the helpers in sbin/. In the configuration: server.yaml,
  // authorized_keys*, known_hosts and apps/. lib/bundle.js sends both, as one folder (but
  // known_hosts, which only this side uses).
  SERVER_CODE: path.join(CODE, 'server'),
  SERVER_CONFIG: path.join(ROOT, 'server'),
  APPS_DIR: path.join(ROOT, 'server', 'apps'),
  ENV_FILE: path.join(ROOT, '.env'),
  EXPORTS_DIR: path.join(ROOT, 'exports'),
};
