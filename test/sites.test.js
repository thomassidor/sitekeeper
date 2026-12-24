'use strict';
// The example configuration (examples/: zones, sites, server.yaml, an app), not whatever is in this repo's own.
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const { validate, caddyConfig } = require('../lib/sites');
const { changes } = require('../lib/deploy');

const base = {
  domain: 'example.com', type: 'static', aliases: ['www.example.com'],
  cache: [{ paths: ['/assets/*'], value: 'immutable' }, { paths: ['*.css'], value: '1y' }, { default: true, value: 'no-cache' }],
  headers: { 'X-Content-Type-Options': 'nosniff' },
};

test('preview config: HTTP on 127.0.0.1:8080, alias redirects to the preview', () => {
  const c = caddyConfig(validate({ ...base, live: false }, 'example.com'));
  assert.match(c, /^http:\/\/example\.com:8080 \{\n\tbind 127\.0\.0\.1\n\troot \* \/srv\/sites\/example\.com\/current/m);
  assert.match(c, /^http:\/\/www\.example\.com:8080 \{\n\tbind 127\.0\.0\.1\n\theader -Server\n\tredir http:\/\/example\.com:8080\{uri\} permanent/m);
});

test('preview config: no access log and no plain-HTTP block of its own', () => {
  const c = caddyConfig(validate({ ...base, live: false }, 'example.com'));
  assert.doesNotMatch(c, /\tlog \{/);
  assert.strictEqual(c.match(/^\S.* \{$/gm).length, 2);
});

test('live config: bare address, no internal TLS, first cache rule wins', () => {
  const c = caddyConfig(validate({ ...base, live: true }, 'example.com'));
  assert.match(c, /^example\.com \{/m);
  assert.doesNotMatch(c, /bind 127/);
  assert.match(c, /@cache1 \{\n\t\tpath \*\.css\n\t\tnot path \/assets\/\*\n\t\}/);
  assert.match(c, /@cachedefault not path \/assets\/\* \*\.css\n\theader @cachedefault Cache-Control "no-cache"/);
  assert.match(c, /\t\tX-Content-Type-Options "nosniff"\n\t\t-Server/);
  assert.match(c, /^www\.example\.com \{\n\tlog \{[^]*?\n\t\}\n\theader -Server\n\tredir https:\/\/example\.com\{uri\} permanent/m);
  // Every block logs to the site's own file, kept 14 days.
  assert.strictEqual(c.match(/output file \/var\/log\/caddy\/example\.com\.access\.log \{/g).length, 3);
  assert.match(c, /\t\troll_keep_for 14d\n/);
  // Plain HTTP for every name goes straight to the https apex, without Caddy's own redirect.
  assert.match(c, /^http:\/\/example\.com, http:\/\/www\.example\.com \{\n\tlog \{[^]*?\n\t\}\n\theader -Server\n\tredir https:\/\/example\.com\{uri\} permanent\n\}/m);
  // Error responses (404) get the same headers, with an empty body.
  assert.match(c, /\thandle_errors \{\n\t\theader \{\n\t\t\tX-Content-Type-Options "nosniff"\n\t\t\tCache-Control "no-store"\n\t\t\t-Server\n\t\t\}\n\t\trespond "" \{err\.status_code\}\n\t\}/);
});

test('log: false leaves out the access log, on every block', () => {
  const app = { domain: 'stats.example.com', type: 'app', app: 'tallykeeper', live: true, aliases: ['s.example.com'] };
  assert.strictEqual(caddyConfig(validate(app, 'stats.example.com')).match(/\tlog \{/g).length, 3);
  const docs = [app, { ...base, live: true }, { domain: 'example.com', type: 'redirect', to: 'https://example.org', live: true }];
  for (const doc of docs) assert.doesNotMatch(caddyConfig(validate({ ...doc, log: false }, doc.domain)), /log/);
  assert.throws(() => validate({ ...app, log: 'no' }, 'stats.example.com'), /log is true or false/);
  assert.throws(() => validate({ domain: 'example.com', type: 'status', log: true }, 'example.com'), /a status site has no log/);
});

test('redirect site: one block for the domain and its aliases, path kept', () => {
  const doc = { domain: 'example.dk', type: 'redirect', to: 'https://example.com', aliases: ['www.example.dk'] };
  const log = '\tlog {\n\t\toutput file /var/log/caddy/example.dk.access.log {\n\t\t\troll_size 10MiB\n\t\t\troll_keep 5\n\t\t\troll_keep_for 14d\n\t\t}\n\t}\n';
  assert.strictEqual(caddyConfig(validate({ ...doc, live: true }, 'example.dk')).split('\n').slice(1).join('\n'),
    'example.dk, www.example.dk {\n' + log + '\theader -Server\n\tredir https://example.com{uri} permanent\n}\n\n' +
    'http://example.dk, http://www.example.dk {\n' + log + '\theader -Server\n\tredir https://example.com{uri} permanent\n}\n');
  assert.match(caddyConfig(validate(doc, 'example.dk')), /^http:\/\/example\.dk:8080, http:\/\/www\.example\.dk:8080 \{\n\tbind 127\.0\.0\.1\n/m);
  assert.throws(() => validate({ ...doc, to: 'https://example.com/x' }, 'example.dk'), /no path/);
  assert.throws(() => validate({ ...doc, to: 'http://example.com' }, 'example.dk'), /https/);
  assert.throws(() => validate({ ...doc, cache: [] }, 'example.dk'), /has no cache/);
});

test('redirect site with headers: on the https answers, not on plain HTTP', () => {
  const doc = { domain: 'example.dk', type: 'redirect', to: 'https://example.com', aliases: ['www.example.dk'], live: true, log: false, headers: { 'Strict-Transport-Security': 'max-age=31536000' } };
  assert.strictEqual(caddyConfig(validate(doc, 'example.dk')).split('\n').slice(1).join('\n'),
    'example.dk, www.example.dk {\n\theader {\n\t\tStrict-Transport-Security "max-age=31536000"\n\t\t-Server\n\t}\n\tredir https://example.com{uri} permanent\n}\n\n' +
    'http://example.dk, http://www.example.dk {\n\theader -Server\n\tredir https://example.com{uri} permanent\n}\n');
  assert.throws(() => validate({ ...doc, headers: { 'X-A': 'a"b' } }, 'example.dk'), /header X-A is not allowed/);
});

test('moved paths: a 301 to the same path on another domain, before file_server', () => {
  const doc = { ...base, live: true, redirects: [{ paths: ['/old', '/old/*'], to: 'https://art.example.com' }] };
  const c = caddyConfig(validate(doc, 'example.com'));
  assert.match(c, /\tfile_server\n\n\t@moved0 path \/old \/old\/\*\n\tredir @moved0 https:\/\/art\.example\.com\{uri\} permanent\n/);
  assert.throws(() => validate({ ...doc, redirects: [{ paths: ['/a'], to: 'https://art.example.com/x' }] }, 'example.com'), /no path/);
  assert.throws(() => validate({ ...doc, redirects: [{ paths: ['/a'], to: 'http://art.example.com' }] }, 'example.com'), /https/);
  assert.throws(() => validate({ ...doc, redirects: [{ paths: ['a b'], to: 'https://art.example.com' }] }, 'example.com'), /odd characters/);
  assert.throws(() => validate({ ...doc, redirects: [{ to: 'https://art.example.com' }] }, 'example.com'), /needs paths/);
  assert.throws(() => validate({ domain: 'example.dk', type: 'redirect', to: 'https://example.com', redirects: [{ paths: ['/a'] }] }, 'example.dk'), /https/);
});

test('moved paths also on aliases and plain HTTP: one hop, before the redirect to the site', () => {
  const doc = { ...base, live: true, redirects: [{ paths: ['/old', '/old/*'], to: 'https://art.example.com' }] };
  const c = caddyConfig(validate(doc, 'example.com'));
  const moved = '\t@moved0 path /old /old/*\n\tredir @moved0 https://art.example.com{uri} permanent\n';
  assert.ok(c.includes('www.example.com {\n'), c);
  assert.strictEqual(c.split(moved).length - 1, 3, c); // the site, its alias, plain HTTP
  assert.ok(c.includes(moved + '\tredir https://example.com{uri} permanent\n}'), c);
});

test('redirect site with moved paths: those go straight to their own domain, the rest to the site', () => {
  const doc = { domain: 'example.dk', type: 'redirect', to: 'https://example.com', aliases: ['www.example.dk'], live: true,
    redirects: [{ paths: ['/old', '/old/*'], to: 'https://art.example.com' }] };
  const c = caddyConfig(validate(doc, 'example.dk'));
  const block = '\theader -Server\n\t@moved0 path /old /old/*\n\tredir @moved0 https://art.example.com{uri} permanent\n\tredir https://example.com{uri} permanent\n}';
  assert.strictEqual(c.split(block).length - 1, 2, c); // https and plain HTTP
});

test('app site: every request to the app on 127.0.0.1, with the headers and logs', () => {
  const c = caddyConfig(validate({ domain: 'stats.example.com', type: 'app', app: 'tallykeeper', live: true, headers: { 'X-Frame-Options': 'DENY' } }, 'stats.example.com'));
  assert.match(c, /^stats\.example\.com \{\n\tencode zstd gzip\n\treverse_proxy 127\.0\.0\.1:4380\n\n\tlog \{/m);
  assert.doesNotMatch(c, /root \*|file_server/);
  assert.match(c, /\t\tX-Frame-Options "DENY"\n\t\t-Server/);
  assert.throws(() => validate({ domain: 'stats.example.com', type: 'app', app: 'nope' }, 'stats.example.com'), /no server\/apps\/nope/);
  assert.throws(() => validate({ domain: 'stats.example.com', type: 'app', app: 'tallykeeper', cache: [] }, 'stats.example.com'), /has no cache/);
  assert.throws(() => validate({ ...base, app: 'tallykeeper' }, 'example.com'), /only an app site/);
});

test('analytics: /_tk/* to tallykeeper, unlogged, before file_server; refused with a CSP that blocks it', () => {
  const c = caddyConfig(validate({ ...base, live: true, analytics: true }, 'example.com'));
  assert.match(c, /\tfile_server\n\n\thandle \/_tk\/\* \{\n\t\tlog_skip\n\t\treverse_proxy 127\.0\.0\.1:4380\n\t\}\n/);
  assert.doesNotMatch(caddyConfig(validate({ ...base, live: true }, 'example.com')), /_tk/);
  const csp = (v) => ({ ...base, analytics: true, headers: { 'Content-Security-Policy': v } });
  assert.throws(() => validate(csp("default-src 'self'; script-src 'none'"), 'example.com'), /script-src 'self'/);
  assert.throws(() => validate(csp("default-src 'self'; connect-src 'none'"), 'example.com'), /connect-src 'self'/);
  validate(csp("default-src 'self'; script-src 'self'; connect-src 'self'"), 'example.com');
  // Caddy sorts try_files before handle: at site level it would send /_tk/ to /index.html.
  const spa = caddyConfig(validate({ ...base, live: true, spa: true, analytics: true }, 'example.com'));
  assert.match(spa, /\n\thandle \{\n\t\ttry_files \{path\} \/index\.html\n\t\tfile_server\n\t\}\n/);
  assert.doesNotMatch(spa, /^\ttry_files/m);
  assert.throws(() => validate({ ...base, analytics: 'yes' }, 'example.com'), /true or false/);
  // An app's site: everything to the app but /_tk/*. A log: false site keeps that.
  const app = { domain: 'example.com', type: 'app', app: 'tallykeeper', live: true };
  const a = caddyConfig(validate({ ...app, analytics: true, log: false }, 'example.com'));
  assert.match(a, /\treverse_proxy 127\.0\.0\.1:4380\n\n\thandle \/_tk\/\* \{\n\t\tlog_skip\n\t\treverse_proxy 127\.0\.0\.1:4380\n\t\}\n/);
  assert.doesNotMatch(a, /access\.log/);
  assert.doesNotMatch(caddyConfig(validate(app, 'example.com')), /_tk/);
  assert.throws(() => validate({ ...app, analytics: 1 }, 'example.com'), /true or false/);
});

test('apps: a path of a static site goes to an app, out of reach of the site\'s headers and cache rules', () => {
  const doc = { ...base, live: true, apps: [{ path: '/demo', app: 'tallykeeper', headers: { 'X-A': 'b' } }] };
  const c = caddyConfig(validate(doc, 'example.com'));
  assert.ok(c.includes('\t@app0 path /demo /demo/*\n\thandle @app0 {\n\t\treverse_proxy 127.0.0.1:4380\n\t}\n\theader @app0 {\n\t\tX-A "b"\n\t\t-Server\n\t}\n'), c);
  assert.ok(c.includes('\t@site not path /demo /demo/*\n\theader @site {\n\t\tX-Content-Type-Options "nosniff"\n\t\t-Server\n\t}\n'), c);
  assert.doesNotMatch(c, /^\theader \{/m);
  assert.match(c, /@cache0 \{\n\t\tpath \/assets\/\*\n\t\tnot path \/demo \/demo\/\*\n/);
  assert.match(c, /@cache1 \{\n\t\tpath \*\.css\n\t\tnot path \/assets\/\* \/demo \/demo\/\*\n/);
  assert.match(c, /@cachedefault not path \/assets\/\* \*\.css \/demo \/demo\/\*\n/);
  // With only the default cache rule, too; and a single-page app's fallback stays out of the way.
  assert.match(caddyConfig(validate({ ...doc, cache: [{ default: true, value: 'x' }] }, 'example.com')), /@cachedefault not path \/demo \/demo\/\*\n/);
  assert.doesNotMatch(caddyConfig(validate({ ...doc, spa: true }, 'example.com')), /^\ttry_files/m);
  // An empty list changes nothing.
  assert.strictEqual(caddyConfig(validate({ ...base, apps: [] }, 'example.com')), caddyConfig(validate(base, 'example.com')));
  const bad = (apps, why) => assert.throws(() => validate({ ...base, apps }, 'example.com'), why, JSON.stringify(apps));
  for (const path of ['/', '/demo/', 'demo', '/a b', '/a*', '/../x', '/_tk', '/Demo', '', undefined]) bad([{ path, app: 'tallykeeper' }], /path is like \/demo/);
  bad([{ path: '/demo', app: 'nope' }], /no server\/apps\/nope/);
  bad([{ path: '/demo', app: 'tallykeeper', cache: [] }], /has no cache/);
  bad([{ path: '/demo', app: 'tallykeeper', headers: { 'X-A': '{env.HOME}' } }], /not allowed/);
  for (const other of ['/demo', '/demo/x']) bad([{ path: '/demo', app: 'tallykeeper' }, { path: other, app: 'tallykeeper' }], /overlap/);
  validate({ ...base, apps: [{ path: '/demo', app: 'tallykeeper' }, { path: '/demo2', app: 'tallykeeper' }] }, 'example.com');
  for (const [type, more] of [['app', { app: 'tallykeeper' }], ['redirect', { to: 'https://example.org' }], ['status', {}]]) {
    assert.throws(() => validate({ domain: 'example.com', type, ...more, apps: [] }, 'example.com'), /has no apps/);
  }
});

test('bad values are refused', () => {
  assert.throws(() => validate({ ...base, domain: 'other.com' }, 'example.com'), /domain is/);
  assert.throws(() => validate({ ...base, headers: { 'X-Evil': 'a"\n}' } }, 'example.com'), /not allowed/);
  assert.throws(() => validate({ ...base, cache: [{ paths: ['/a b'], value: 'x' }] }, 'example.com'), /odd characters/);
});

test('not_found: a 404 has the page /404.html, with the headers of every error; the other errors stay empty', () => {
  const c = caddyConfig(validate({ ...base, live: true, not_found: true }, 'example.com'));
  const headers = '\t\theader {\n\t\t\tX-Content-Type-Options "nosniff"\n\t\t\tCache-Control "no-store"\n\t\t\t-Server\n\t\t}\n';
  assert.ok(c.includes(`\thandle_errors 404 {\n${headers}\t\trewrite * /404.html\n\t\tfile_server\n\t}\n\n\thandle_errors {\n${headers}\t\trespond "" {err.status_code}\n\t}\n`));
  assert.doesNotMatch(caddyConfig(validate(base, 'example.com')), /404/);
  assert.throws(() => validate({ ...base, not_found: true, spa: true }, 'example.com'), /not_found doesn't go with spa/);
  assert.throws(() => validate({ ...base, not_found: '/404.html' }, 'example.com'), /not_found is true or false/);
  assert.throws(() => validate({ domain: 'example.dk', type: 'redirect', to: 'https://example.com', not_found: true }, 'example.dk'), /a redirect has no not_found/);
});

test('deploy changes: new, changed, removed, unchanged', () => {
  const live = { 'a.html': { sha256: '1' }, 'b.css': { sha256: '2' }, 'old.js': { sha256: '3' } };
  const next = { 'a.html': { sha256: '1' }, 'b.css': { sha256: '9' }, 'new.js': { sha256: '4' } };
  assert.deepStrictEqual(changes(next, live), { upload: ['b.css', 'new.js'], remove: ['old.js'], unchanged: 1 });
});

test('a status site serves only /srv/status, unlogged and uncached, and has nothing else', () => {
  const doc = { domain: 'status.example.com', type: 'status', live: true, headers: { 'Access-Control-Allow-Origin': '*' } };
  const c = caddyConfig(validate(doc, 'status.example.com'));
  assert.match(c, /^status\.example\.com \{\n\troot \* \/srv\/status\n\tfile_server\n\theader Cache-Control "no-store"\n/m);
  assert.match(c, /\t\tAccess-Control-Allow-Origin "\*"\n/);
  assert.doesNotMatch(c, /\blog\b|access\.log/); // the file's path is its secret
  assert.match(c, /^http:\/\/status\.example\.com \{\n\theader -Server\n\tredir https:\/\/status\.example\.com\{uri\} permanent\n\}/m);
  for (const k of ['aliases', 'cache', 'redirects', 'analytics', 'app', 'spa']) {
    assert.throws(() => validate({ ...doc, [k]: k === 'aliases' ? ['www.status.example.com'] : true }, 'status.example.com'), /a status site has no/);
  }
});

test('live and spa are true or false: YAML reads "no" as a word, not as false', () => {
  const doc = { domain: 'example.com', type: 'static' };
  for (const k of ['live', 'spa']) for (const v of ['no', 'false', 0]) assert.throws(() => validate({ ...doc, [k]: v }, 'example.com'), new RegExp(`${k} is true or false`));
  assert.strictEqual(validate({ ...doc, live: false }, 'example.com').live, false);
});

test('a single-page app: a cache rule is for files that exist, and the page sent in place of one is not kept', () => {
  const c = caddyConfig(validate({ ...base, live: true, spa: true }, 'example.com'));
  assert.match(c, /@cache0 \{\n\t\tpath \/assets\/\*\n\t\tfile \{path\}\n\t\}/);
  assert.match(c, /@cache1 \{\n\t\tpath \*\.css\n\t\tfile \{path\}\n\t\tnot path \/assets\/\*\n\t\}/);
  assert.match(c, /\t@fallback \{\n\t\tpath \/assets\/\* \*\.css\n\t\tnot file \{path\}\n\t\}\n\theader @fallback Cache-Control "no-cache"\n/);
  const apps = [{ path: '/demo', app: 'tallykeeper' }];
  assert.match(caddyConfig(validate({ ...base, spa: true, apps }, 'example.com')), /\t\tnot file \{path\}\n\t\tnot path \/demo \/demo\/\*\n/);
  // Nothing to keep apart without such a rule, and other sites answer 404.
  assert.doesNotMatch(caddyConfig(validate({ ...base, spa: true, cache: [{ default: true, value: 'no-cache' }] }, 'example.com')), /fallback|file \{path\}/);
  assert.doesNotMatch(caddyConfig(validate(base, 'example.com')), /fallback|file \{path\}/);
});

test('a name twice in one site is refused', () => {
  assert.throws(() => validate({ ...base, aliases: ['example.com'] }, 'example.com'), /example\.com is there twice/);
  assert.throws(() => validate({ ...base, aliases: ['www.example.com', 'www.example.com'] }, 'example.com'), /www\.example\.com is there twice/);
});
