'use strict';
// server/sbin/sitekeeper-caddy refuses any site config hostctl wouldn't write. These run its
// `check` (no root needed) on what lib/sites.js generates, and on configs it must refuse.
// The example configuration (examples/: zones, sites, server.yaml, an app), not whatever is in this repo's own.
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { validate, caddyConfig, listSites, loadSite } = require('../lib/sites');

const HELPER = path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-caddy');
// Git Bash on Windows, bash elsewhere. Skipped where there's none.
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;
const check = (domain, config) => spawnSync('bash', [HELPER, 'check', domain], { input: config, encoding: 'utf8' });

test('every site hostctl knows passes, live and in preview', { skip: !hasBash && 'no bash' }, () => {
  for (const d of listSites()) {
    for (const live of [true, false]) {
      const site = { ...loadSite(d), live };
      const r = check(d, caddyConfig(site));
      assert.strictEqual(r.status, 0, `${d} live=${live}: ${r.stderr}`);
    }
  }
  const spa = validate({ domain: 'example.com', type: 'static', spa: true, aliases: ['www.example.com'], cache: [{ paths: ['/a/*'], value: 'x' }, { default: true, value: 'no-cache' }], headers: { 'X-A': 'b' } }, 'example.com');
  assert.strictEqual(check('example.com', caddyConfig(spa)).status, 0);
  const notFound = validate({ domain: 'example.com', type: 'static', not_found: true, headers: { 'X-A': 'b' } }, 'example.com');
  for (const live of [true, false]) assert.strictEqual(check('example.com', caddyConfig({ ...notFound, live })).status, 0);
  const moved = validate({ domain: 'example.com', type: 'static', live: true, redirects: [{ paths: ['/a', '/a/*'], to: 'https://art.example.com' }] }, 'example.com');
  assert.strictEqual(check('example.com', caddyConfig(moved)).status, 0);
  const redirect = validate({ domain: 'example.com', type: 'redirect', to: 'https://example.org', aliases: ['www.example.com'], redirects: [{ paths: ['/a'], to: 'https://art.example.com' }], headers: { 'X-A': 'b' } }, 'example.com');
  for (const live of [true, false]) assert.strictEqual(check('example.com', caddyConfig({ ...redirect, live })).status, 0);
  const tracked = validate({ domain: 'example.com', type: 'static', live: true, analytics: true }, 'example.com');
  assert.strictEqual(check('example.com', caddyConfig(tracked)).status, 0);
  assert.strictEqual(check('example.com', caddyConfig({ ...tracked, spa: true })).status, 0);
  const withApps = validate({ domain: 'example.com', type: 'static', live: true, analytics: true, cache: [{ paths: ['/a/*'], value: 'x' }, { default: true, value: 'no-cache' }], headers: { 'X-A': 'b' },
    apps: [{ path: '/demo', app: 'tallykeeper', headers: { 'X-B': 'c' } }, { path: '/more/two', app: 'tallykeeper' }] }, 'example.com');
  for (const more of [{}, { live: false }, { spa: true }]) assert.strictEqual(check('example.com', caddyConfig({ ...withApps, ...more })).status, 0);
  for (const live of [true, false]) {
    const appSite = validate({ domain: 'stats.example.com', type: 'app', app: 'tallykeeper', live, headers: { 'X-A': 'b' } }, 'stats.example.com');
    assert.strictEqual(check('stats.example.com', caddyConfig(appSite)).status, 0);
    assert.strictEqual(check('stats.example.com', caddyConfig({ ...appSite, analytics: 4380 })).status, 0);
  }
});

test('configs that reach beyond the site are refused', { skip: !hasBash && 'no bash' }, () => {
  const bad = [
    'example.com {\n\troot * /var/lib/caddy\n\tfile_server\n}\n',
    'example.com {\n\troot * /srv/sites/other.com/current\n}\n',
    'example.com {\n\treverse_proxy unix//run/caddy/admin.sock\n}\n',
    '{\n\tadmin 0.0.0.0:2019\n}\n',
    'import /etc/passwd\n',
    'example.com {\n\theader X-Leak "{file./var/lib/caddy/key}"\n}\n',
    'example.com {\n\theader {\n\t\tX-Leak {env.HOME}\n\t}\n}\n',
    'example.com, :80 {\n}\n',
    'example.com {\n\tfile_server\n',
    '# nothing\n',
    // Caddy fills in {$HOME:...} before it sees the comment: it would read root, not header, at site level.
    'example.com {\n\t# {$HOME:\n\theader {\n\t# }\n\troot "/var/lib/caddy"\n\t# {$HOME:\n\t}\n\tfile_server\n}\n',
    'example.com {\n\t# {$X}\n\tfile_server\n}\n',
    // Proxies: only to 127.0.0.1:4300-4399, nothing else in the /_tk/ handler.
    'example.com {\n\treverse_proxy 127.0.0.1:2019\n}\n',
    'example.com {\n\treverse_proxy unix//run/caddy/admin.sock\n}\n',
    'example.com {\n\treverse_proxy evil.com:4380\n}\n',
    'example.com {\n\treverse_proxy 127.0.0.1:4380 127.0.0.1:2019\n}\n',
    'example.com {\n\treverse_proxy 127.0.0.1:{http.request.header.p}\n}\n',
    'example.com {\n\thandle /_tk/* {\n\t\troot * /var/lib/caddy\n\t\tfile_server\n\t}\n}\n',
    'example.com {\n\thandle /* {\n\t\treverse_proxy 127.0.0.1:4380\n\t}\n}\n',
    'example.com {\n\thandle /_tk/* {\n\t\treverse_proxy 127.0.0.1:4380 {\n\t\t\theader_up Host x\n\t\t}\n\t}\n}\n',
    'example.com {\n\thandle {\n\t\troot * /var/lib/caddy\n\t}\n}\n',
    'example.com {\n\thandle {\n\t\treverse_proxy 127.0.0.1:4380\n\t}\n}\n',
    // A path that is an app: the same proxy only, and nothing else in its handler.
    'example.com {\n\thandle @app0 {\n\t\treverse_proxy 127.0.0.1:2019\n\t}\n}\n',
    'example.com {\n\thandle @app0 {\n\t\troot * /var/lib/caddy\n\t\tfile_server\n\t}\n}\n',
    'example.com {\n\thandle @app0 {\n\t\treverse_proxy 127.0.0.1:4380 {\n\t\t\theader_up Host x\n\t\t}\n\t}\n}\n',
    'example.com {\n\thandle @a /x {\n\t\treverse_proxy 127.0.0.1:4380\n\t}\n}\n',
    'example.com {\n\theader @a b {\n\t\tX-A "b"\n\t}\n}\n',
    // Matchers: whether the requested file exists, no other file and no other root.
    'example.com {\n\t@a {\n\t\tfile /etc/passwd\n\t}\n}\n',
    'example.com {\n\t@a {\n\t\tfile {\n\t\t\troot /var/lib/caddy\n\t\t}\n\t}\n}\n',
    'example.com {\n\t@a {\n\t\tfile {path} {uri}\n\t}\n}\n',
    'example.com {\n\theader @app0 {\n\t\troot * /var/lib/caddy\n\t}\n}\n',
    // The 404 page: /404.html from the site's own root, nothing else.
    'example.com {\n\thandle_errors 404 {\n\t\trewrite * /{path}\n\t\tfile_server\n\t}\n}\n',
    'example.com {\n\thandle_errors 404 {\n\t\troot * /var/lib/caddy\n\t\tfile_server\n\t}\n}\n',
    'example.com {\n\thandle_errors 404 {\n\t\treverse_proxy 127.0.0.1:2019\n\t}\n}\n',
    'example.com {\n\thandle_errors 500 {\n\t\tfile_server\n\t}\n}\n',
    // Moved paths: only to https://<domain>{uri}, nothing else from the request.
    'example.com {\n\tredir @a http://evil.com{uri} permanent\n}\n',
    'example.com {\n\tredir @a https://evil.com/{path} permanent\n}\n',
    'example.com {\n\tredir @a https://evil.com{http.request.header.x}{uri} permanent\n}\n',
    // Access logs: only the site's own file, only the roll settings hostctl writes.
    'example.com {\n\tlog {\n\t\toutput file /var/log/caddy/other.com.access.log {\n\t\t}\n\t}\n}\n',
    'example.com {\n\tlog {\n\t\toutput file /etc/cron.d/x {\n\t\t}\n\t}\n}\n',
    'example.com {\n\tlog {\n\t\toutput stderr\n\t}\n}\n',
    'example.com {\n\tlog {\n\t\toutput file /var/log/caddy/example.com.access.log {\n\t\t\tmode 0666\n\t\t}\n\t}\n}\n',
    'example.com {\n\tlog {\n\t\tformat console\n\t}\n}\n',
  ];
  for (const b of bad) assert.notStrictEqual(check('example.com', b).status, 0, `accepted:\n${b}`);
  assert.notStrictEqual(check('../etc', 'x\n').status, 0);
});

// Every line of this looks allowed on its own, but Caddy reads `\"` as part of the quoted string,
// so for Caddy the `header {` block never opens and `root "/var/lib/caddy"` is a site directive
// (`caddy adapt` on the server: root /var/lib/caddy + file_server, 2026-12-10).
const SMUGGLE = [
  'example.com {', '\tfile_server', '\theader X "a\\"', '\theader {', '\t\tY "b\\"',
  '\t\troot "/var/lib/caddy"', '\t\theader "x\\"', '\t}', '\theader X "d\\"', '}', '',
].join('\n');

test('escapes, other quotes and odd bytes are refused', { skip: !hasBash && 'no bash' }, () => {
  const bad = [
    SMUGGLE,
    'example.com {\n\theader X "a\\b"\n}\n',
    'example.com {\n\theader X "`a`"\n}\n',
    '# a \\ in a comment\nexample.com {\n}\n',
    'example.com {\n\tfile_server\u0000\n}\n',
    'example.com {\n\theader X "æ"\n}\n',
  ];
  for (const b of bad) assert.notStrictEqual(check('example.com', b).status, 0, `accepted:\n${b}`);
  // Tabs, CRLF line ends and plain punctuation in values still pass.
  assert.strictEqual(check('example.com', 'example.com {\r\n\theader X "a; b=c, d/e (f)"\r\n}\r\n').status, 0);
});

test('hostctl refuses header and cache values the helper would refuse', () => {
  const site = (extra) => ({ domain: 'example.com', type: 'static', ...extra });
  for (const v of ['a\\"', '`x`', '{env.HOME}', 'a"b', 'line\nbreak', 'æ']) {
    assert.throws(() => validate(site({ headers: { 'X-A': v } }), 'example.com'), /not allowed/, `header ${JSON.stringify(v)}`);
    assert.throws(() => validate(site({ cache: [{ default: true, value: v }] }), 'example.com'), /not allowed/, `cache ${JSON.stringify(v)}`);
  }
  assert.doesNotThrow(() => validate(site({ headers: { 'X-A': 'max-age=31536000; includeSubDomains' } }), 'example.com'));
});

test('a config Caddy won\'t load is taken back out', { skip: (!hasBash || process.platform !== 'linux' || process.getuid() !== 0) && 'needs root' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-caddy-'));
  try {
    const sh = (name, body) => fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    sh('helper', fs.readFileSync(HELPER, 'utf8').replace(/^SITES=.*$/m, `SITES=${dir}`));
    sh('runuser', 'exit 0'); // caddy validate: fine
    sh('systemctl', `echo "$*" >> ${dir}/log; grep -q new ${dir}/example.com.caddy 2>/dev/null && exit 1; exit 0`); // the reload isn't
    const run = (text) => spawnSync('bash', [path.join(dir, 'helper'), 'install', 'example.com'], { input: `# ${text}\nexample.com {\n\tfile_server\n}\n`, encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` } });
    assert.strictEqual(run('old').status, 0);
    const r = run('new');
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /previous one is back/);
    assert.match(fs.readFileSync(path.join(dir, 'example.com.caddy'), 'utf8'), /^# old/);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'log'), 'utf8'), 'reload caddy\n'.repeat(3)); // the last one with the old config
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
