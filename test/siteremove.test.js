'use strict';
// The example configuration (examples/: zones, sites, server.yaml, an app), not whatever is in this repo's own.
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { purgeScript } = require('../lib/commands/site');

test('purgeScript refuses anything but a domain', () => {
  for (const bad of ['', '../etc', 'a b.com', "x.com'; rm -rf /", '*.com']) assert.throws(() => purgeScript(bad));
});

test('purgeScript deletes only /srv/sites/<domain>, and refuses while a Caddy config exists', () => {
  const s = purgeScript('old.example.com');
  assert.match(s, /\/etc\/caddy\/sites\/old\.example\.com\.caddy/);
  assert.match(s, /rm -rf -- '\/srv\/sites\/old\.example\.com'$/m);
  assert.strictEqual((s.match(/rm /g) || []).length, 1);
});

test('purgeScript runs: refuses with a config, deletes the folder without one', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'purge-'));
  const fix = (sc) => sc.replaceAll('/etc/caddy/sites', `${root}/caddy`).replaceAll('/srv/sites', `${root}/srv`);
  fs.mkdirSync(`${root}/caddy`); fs.mkdirSync(`${root}/srv/old.example.com/releases/r1`, { recursive: true });
  fs.writeFileSync(`${root}/caddy/old.example.com.caddy`, '');
  assert.throws(() => execFileSync('bash', ['-c', fix(purgeScript('old.example.com'))], { stdio: 'pipe' }));
  assert.ok(fs.existsSync(`${root}/srv/old.example.com`));
  fs.rmSync(`${root}/caddy/old.example.com.caddy`);
  execFileSync('bash', ['-c', fix(purgeScript('old.example.com'))], { stdio: 'pipe' });
  assert.ok(!fs.existsSync(`${root}/srv/old.example.com`));
  assert.ok(fs.existsSync(`${root}/srv`));
  fs.rmSync(root, { recursive: true });
});
