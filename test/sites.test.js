'use strict';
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
  assert.match(c, /\thandle_errors \{\n\t\theader \{\n\t\t\tX-Content-Type-Options "nosniff"\n\t\t\t-Server\n\t\t\}\n\t\trespond "" \{err\.status_code\}\n\t\}/);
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

test('bad values are refused', () => {
  assert.throws(() => validate({ ...base, domain: 'other.com' }, 'example.com'), /domain is/);
  assert.throws(() => validate({ ...base, headers: { 'X-Evil': 'a"\n}' } }, 'example.com'), /not allowed/);
  assert.throws(() => validate({ ...base, cache: [{ paths: ['/a b'], value: 'x' }] }, 'example.com'), /odd characters/);
});

test('deploy changes: new, changed, removed, unchanged', () => {
  const live = { 'a.html': { sha256: '1' }, 'b.css': { sha256: '2' }, 'old.js': { sha256: '3' } };
  const next = { 'a.html': { sha256: '1' }, 'b.css': { sha256: '9' }, 'new.js': { sha256: '4' } };
  assert.deepStrictEqual(changes(next, live), { upload: ['b.css', 'new.js'], remove: ['old.js'], unchanged: 1 });
});
