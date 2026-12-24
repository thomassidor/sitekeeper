'use strict';
// sites/<domain>/site.yaml, and the Caddy config generated from it.
//
//   domain: example.com
//   type: static
//   live: false            # false: preview on the server's 127.0.0.1:8080, plain HTTP (only the server
//                          # can reach it); true: the real address with a real certificate
//   aliases: [www.example.com]     # 301 to https://<domain>{uri}
//   spa: false             # true: unknown paths get /index.html (under a cache rule's paths with no-cache, not
//                          # the rule's value: a missing /assets/x.js must not stay a page for a year)
//   not_found: true        # a path without a file gets the site's own /404.html, still as a 404 (not with spa)
//   cache:                 # first match wins; paths are Caddy path matchers
//     - { paths: ["/assets/*"], value: "public, max-age=31536000, immutable" }
//     - { default: true, value: "no-cache" }
//   headers: { X-Content-Type-Options: nosniff }
//   redirects:             # these paths go to the same path on another https domain, with a 301
//     - { paths: ["/old", "/old/*"], to: https://art.example.com }
//   analytics: true        # /_tk/* goes to tallykeeper (server/apps/tallykeeper), not logged; the
//                          # pages then load /_tk/script.js, so the CSP must allow 'self' scripts and connects
//   apps:                  # these paths of the site are apps (server/apps/<app>), the rest stays files
//     - { path: /demo, app: demo, headers: { ... } }
//                          # /demo and /demo/* go to the app with the path unchanged, so the app has to
//                          # know it's there. The site's headers and cache rules don't apply under it:
//                          # the app sends its own, plus the ones given here (optional)
//
// A site served by an app (server/apps/<app>, a container on 127.0.0.1:<port>):
//   domain: stats.example.com
//   type: app
//   app: tallykeeper       # Caddy proxies every request to it
//   headers: { ... }       # optional, as for a static site
//   log: false             # optional, on any site: no access log. For an app whose addresses are secrets
//                          # (a token in the path): the log would keep each one, in plain text, for 14 days
//
// The server's own state as JSON (server/sbin/sitekeeper-status writes it every minute), for a
// dashboard to poll. It's served only at https://<domain>/<token>.json; the token is on the server
// only (sudo sitekeeper-status path, as the owner). / is a 403 and everything else a 404, and nothing is logged.
//   domain: status.example.com
//   type: status
//   headers: { Access-Control-Allow-Origin: "*" }   # optional: lets a page elsewhere fetch it
//
// A domain that only redirects (no files, no deploys):
//   domain: example.net
//   type: redirect
//   to: https://example.com        # every path goes to <to>{uri} with a 301
//   aliases: [www.example.net]     # redirect the same way
//   redirects:             # optional: these paths go elsewhere instead, in one hop (as for a static site)
//     - { paths: ["/old", "/old/*"], to: https://other.example.com }
//   headers: { ... }       # optional, on the https redirects, such as Strict-Transport-Security
//
// A static site's redirects also apply on its aliases and on plain HTTP, so an old address never
// takes two hops (http://www.<domain>/old goes straight to https://other.example.com/old).

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const { loadApp } = require('./apps');
const { SITES_DIR } = require('./paths');
const SRV = '/srv/sites';
const PREVIEW_PORT = 8080;
const STATUS_DIR = '/srv/status';
const ANALYTICS_APP = 'tallykeeper';
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
// https://<domain> with no path: where a redirect may point.
const httpsOrigin = (v) => { const m = /^https:\/\/([a-z0-9.-]+)$/.exec(v || ''); return !!m && DOMAIN.test(m[1]); };
// Header and cache values: printable ASCII without " \ ` { }, as server/sbin/sitekeeper-caddy
// requires (a \ or ` could make Caddy read the lines after it differently from the check there).
const plainValue = (v) => /^[\x20-\x7e]*$/.test(v) && !/["\\`{}]/.test(v);

function sitePath(domain) {
  return path.join(SITES_DIR, domain, 'site.yaml');
}

function listSites() {
  if (!fs.existsSync(SITES_DIR)) return [];
  return fs.readdirSync(SITES_DIR).filter((d) => fs.existsSync(sitePath(d)));
}

function loadSite(domain) {
  if (!DOMAIN.test(domain)) throw new Error(`not a domain: ${domain}`);
  const file = sitePath(domain);
  if (!fs.existsSync(file)) throw new Error(`no sites/${domain}/site.yaml; run "hostctl site add ${domain}"`);
  const site = validate(YAML.parse(fs.readFileSync(file, 'utf8')), domain);
  // Caddy refuses a name that two sites have. One live and one in preview may share it: they are served on
  // different ports, and that is how a site is tried out next to the one it replaces.
  for (const other of listSites().filter((d) => d !== domain)) {
    const o = YAML.parse(fs.readFileSync(sitePath(other), 'utf8')) || {};
    if (!!o.live !== site.live) continue;
    const both = [site.domain, ...site.aliases].find((n) => [other, ...(o.aliases || [])].includes(n));
    if (both) throw new Error(`${domain} and ${other} both have the name ${both}`);
  }
  return site;
}

function validate(doc, domain) {
  if (doc.domain !== domain) throw new Error(`sites/${domain}/site.yaml: domain is "${doc.domain}"`);
  if (!['static', 'redirect', 'app', 'status'].includes(doc.type)) throw new Error(`${domain}: type must be static, redirect, app or status`);
  // YAML's booleans are true and false: `live: no` is the word "no", which would count as true.
  for (const k of ['live', 'spa', 'not_found', 'log']) if (doc[k] !== undefined && typeof doc[k] !== 'boolean') throw new Error(`${domain}: ${k} is true or false (got "${doc[k]}")`);
  const aliases = doc.aliases || [];
  for (const a of aliases) if (!DOMAIN.test(a)) throw new Error(`${domain}: alias "${a}" is not a domain`);
  const twice = [domain, ...aliases].find((n, i, all) => all.indexOf(n) !== i);
  if (twice) throw new Error(`${domain}: the name ${twice} is there twice`);
  const headers = validHeaders(doc.headers, domain);
  if (doc.type === 'redirect') {
    if (!httpsOrigin(doc.to)) throw new Error(`${domain}: to must be https://<domain>, with no path (got "${doc.to}")`);
    for (const k of ['spa', 'not_found', 'cache', 'analytics', 'app', 'apps']) if (doc[k] !== undefined) throw new Error(`${domain}: a redirect has no ${k}`);
    return { domain, type: 'redirect', live: !!doc.live, aliases, to: doc.to, redirects: validRedirects(doc, domain), headers, log: doc.log !== false };
  }
  if (doc.type === 'status') {
    for (const k of ['aliases', 'spa', 'not_found', 'cache', 'redirects', 'analytics', 'app', 'apps', 'log']) if (doc[k] !== undefined) throw new Error(`${domain}: a status site has no ${k}`);
    return { domain, type: 'status', live: !!doc.live, aliases: [], headers };
  }
  if (doc.type === 'app') {
    for (const k of ['spa', 'not_found', 'cache', 'redirects', 'apps']) if (doc[k] !== undefined) throw new Error(`${domain}: an app site has no ${k}`);
    const app = loadApp(doc.app);
    return { domain, type: 'app', live: !!doc.live, aliases, headers, app: app.name, port: app.port, healthPath: app.health || '/', analytics: analyticsPort(doc, headers, domain), log: doc.log !== false };
  }
  if (doc.app !== undefined) throw new Error(`${domain}: only an app site has app`);
  if (doc.spa && doc.not_found) throw new Error(`${domain}: not_found doesn't go with spa, where a path without a file gets /index.html`);
  const cache = doc.cache || [];
  for (const c of cache) {
    if (!c.value || (!c.default && !(c.paths || []).length)) throw new Error(`${domain}: each cache rule needs value and paths (or default: true)`);
    for (const p of c.paths || []) if (!/^[\w*./-]+$/.test(p)) throw new Error(`${domain}: cache path "${p}" has odd characters`);
    if (!plainValue(String(c.value))) throw new Error(`${domain}: cache value "${c.value}" is not allowed`);
  }
  const redirects = validRedirects(doc, domain);
  const analytics = analyticsPort(doc, headers, domain);
  return { domain, type: 'static', live: !!doc.live, aliases, spa: !!doc.spa, notFound: !!doc.not_found, cache, headers, redirects, analytics, apps: validApps(doc, domain), log: doc.log !== false, root: `${SRV}/${domain}/current` };
}

// The port of tallykeeper when the site has analytics: true, else null.
function analyticsPort(doc, headers, domain) {
  if (doc.analytics !== undefined && typeof doc.analytics !== 'boolean') throw new Error(`${domain}: analytics is true or false`);
  if (!doc.analytics) return null;
  // The tracker is /_tk/script.js, posting to /_tk/e: a CSP that says 'none' would block both.
  const csp = String(headers['Content-Security-Policy'] || '');
  for (const d of ['script-src', 'connect-src']) {
    if (new RegExp(`(^|;)\\s*${d}\\s+'none'`).test(csp)) throw new Error(`${domain}: analytics needs ${d} 'self' in the CSP, not 'none'`);
  }
  return loadApp(ANALYTICS_APP).port;
}

function validHeaders(given, domain) {
  const headers = given || {};
  for (const [k, v] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]+$/.test(k) || !plainValue(String(v))) throw new Error(`${domain}: header ${k} is not allowed`);
  }
  return headers;
}

// A static site's paths that are apps: each a path of its own (none inside another, so their order
// doesn't matter), and not /_tk, which is the tracker's. The health path is asked for under the path.
function validApps(doc, domain) {
  const list = doc.apps === undefined ? [] : doc.apps;
  if (!Array.isArray(list)) throw new Error(`${domain}: apps is a list`);
  const out = list.map((a) => {
    for (const k of Object.keys(a || {})) if (!['path', 'app', 'headers'].includes(k)) throw new Error(`${domain}: an app's path has no ${k}`);
    if (!/^(\/[a-z0-9][a-z0-9._-]*)+$/.test(a?.path || '')) throw new Error(`${domain}: an app's path is like /demo, in lower case and without a / at the end (got "${a?.path}")`);
    const app = loadApp(a.app);
    return { path: a.path, app: app.name, port: app.port, healthPath: `${a.path}${app.health || '/'}`, headers: validHeaders(a.headers, domain) };
  });
  out.forEach((a, i) => out.slice(i + 1).forEach((b) => {
    if (`${a.path}/`.startsWith(`${b.path}/`) || `${b.path}/`.startsWith(`${a.path}/`)) throw new Error(`${domain}: the app paths ${a.path} and ${b.path} overlap`);
  }));
  return out;
}

// A site's path redirects: each a list of paths and an https://<domain> they go to, path kept.
function validRedirects(doc, domain) {
  const redirects = doc.redirects || [];
  if (!Array.isArray(redirects)) throw new Error(`${domain}: redirects is a list`);
  for (const r of redirects) {
    if (!httpsOrigin(r.to)) throw new Error(`${domain}: a redirect's to must be https://<domain>, with no path (got "${r.to}")`);
    if (!(r.paths || []).length) throw new Error(`${domain}: each redirect needs paths`);
    for (const p of r.paths) if (!/^\/[\w*./-]*$/.test(p)) throw new Error(`${domain}: redirect path "${p}" has odd characters`);
  }
  return redirects;
}

const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;

// Access logs (live sites only; preview traffic is our own): JSON, one file per site in
// /var/log/caddy, rolled by Caddy itself and kept 14 days. Caddy leaves Cookie and Authorization
// headers out of them. Only root and caddy can read them.
const LOG_KEEP = { size: '10MiB', count: 5, days: '14d' };
const logBlock = (domain) => [
  '\tlog {',
  `\t\toutput file /var/log/caddy/${domain}.access.log {`,
  `\t\t\troll_size ${LOG_KEEP.size}`,
  `\t\t\troll_keep ${LOG_KEEP.count}`,
  `\t\t\troll_keep_for ${LOG_KEEP.days}`,
  '\t\t}',
  '\t}',
];

// A header block: these headers, any more lines, and no Server header. `matcher` (with its space) limits it.
const headerBlock = (indent, headers, more = [], matcher = '') => [
  `${indent}header ${matcher}{`,
  ...Object.entries(headers).map(([k, v]) => `${indent}\t${k} ${q(v)}`),
  ...more.map((l) => `${indent}\t${l}`),
  `${indent}\t-Server`,
  `${indent}}`,
];

// The Caddyfile block(s) for one site.
function caddyConfig(site) {
  // Preview: plain HTTP on 127.0.0.1 only. No certificate policy, so it can share a hostname with
  // a live site (Caddy refuses one hostname with both a real and an internal certificate).
  const addr = (host) => (site.live ? host : `http://${host}:${PREVIEW_PORT}`);
  const bind = site.live ? null : '\tbind 127.0.0.1';
  // A status site logs nothing, not even its plain-HTTP redirect: the file's path is its secret.
  // Nor does one with log: false.
  const log = site.live && site.type !== 'status' && site.log !== false ? logBlock(site.domain) : [];
  const lines = [];
  const moved = site.redirects || [];
  // Paths that are apps. The app's own headers count there, so everything the site says about headers and
  // caching leaves these paths out.
  const appPaths = (site.apps || []).flatMap((a) => [a.path, `${a.path}/*`]);
  const movedLines = (r, i) => [`\t@moved${i} path ${r.paths.join(' ')}`, `\tredir @moved${i} ${r.to}{uri} permanent`];
  // A block that only redirects every path, with these headers and no Server header: the site's moved paths
  // straight to where they went, everything else to <to>. Caddy sorts a redir without a matcher
  // after the ones with one.
  const redirectBlock = (hosts, to, headers = {}) => {
    lines.push(`${hosts.join(', ')} {`);
    if (bind) lines.push(bind);
    lines.push(...log);
    lines.push(...(Object.keys(headers).length ? headerBlock('\t', headers) : ['\theader -Server']));
    moved.forEach((r, i) => lines.push(...movedLines(r, i)));
    lines.push(`\tredir ${to}{uri} permanent`);
    lines.push('}');
  };
  // Live: our own plain-HTTP block for every name, straight to the final https address in one
  // hop. Caddy then adds no redirect of its own (which sends "Server: Caddy" and a 308).
  // ACME's HTTP challenge is answered by Caddy before any site's routes, so it still works.
  const httpRedirect = (to) => {
    if (!site.live) return;
    lines.push('');
    redirectBlock([site.domain, ...site.aliases].map((h) => `http://${h}`), to);
  };
  lines.push(`# Generated by hostctl from sites/${site.domain}/site.yaml. Do not edit on the server.`);
  if (site.type === 'redirect') {
    // The headers on https only: over plain HTTP a browser ignores HSTS, and a server shouldn't send it.
    redirectBlock([site.domain, ...site.aliases].map(addr), site.to, site.headers);
    httpRedirect(site.to);
    return lines.join('\n') + '\n';
  }
  lines.push(`${addr(site.domain)} {`);
  if (bind) lines.push(bind);
  // The status file: no log (its path is the secret), never cached.
  if (site.type === 'status') {
    lines.push(`\troot * ${STATUS_DIR}`);
    lines.push('\tfile_server');
    lines.push('\theader Cache-Control "no-store"');
    return finish();
  }
  if (site.type === 'app') {
    lines.push('\tencode zstd gzip');
    lines.push(`\treverse_proxy 127.0.0.1:${site.port}`);
    tracker();   // Caddy runs handle before the reverse_proxy above
    return finish();
  }
  lines.push(`\troot * ${site.root}`);
  lines.push('\tencode zstd gzip');
  // Caddy runs try_files before any handle, so at site level it would turn /_tk/script.js into
  // /index.html before the tracker's handler below sees it: with analytics it gets a handle of its own.
  // The same goes for the paths that are apps.
  if (site.spa && (site.analytics || site.apps.length)) lines.push('\thandle {', '\t\ttry_files {path} /index.html', '\t\tfile_server', '\t}');
  else {
    if (site.spa) lines.push('\ttry_files {path} /index.html');
    lines.push('\tfile_server');
  }
  // Paths that moved to another site; Caddy runs redir before file_server.
  moved.forEach((r, i) => lines.push('', ...movedLines(r, i)));
  tracker();
  // Each to its app, the path kept.
  site.apps.forEach((a, i) => {
    lines.push('');
    lines.push(`\t@app${i} path ${a.path} ${a.path}/*`);
    lines.push(`\thandle @app${i} {`);
    lines.push(`\t\treverse_proxy 127.0.0.1:${a.port}`);
    lines.push('\t}');
    lines.push(...headerBlock('\t', a.headers, [], `@app${i} `));
  });
  if (log.length) lines.push('', ...log);
  const specific = site.cache.filter((c) => !c.default);
  specific.forEach((c, i) => {
    // Each rule excludes the earlier ones, so the first match wins.
    const earlier = [...specific.slice(0, i).flatMap((e) => e.paths), ...appPaths];
    lines.push('');
    lines.push(`\t@cache${i} {`);
    lines.push(`\t\tpath ${c.paths.join(' ')}`);
    if (site.spa) lines.push('\t\tfile {path}');
    if (earlier.length) lines.push(`\t\tnot path ${earlier.join(' ')}`);
    lines.push('\t}');
    lines.push(`\theader @cache${i} Cache-Control ${q(c.value)}`);
  });
  // A single-page app answers a path without a file with /index.html, so there the rules above are only for
  // files that exist (`file {path}` is the test try_files makes). The page itself, sent for a missing
  // /assets/x.js, would otherwise be kept in its place for as long as the rule says.
  if (site.spa && specific.length) {
    lines.push('', '\t@fallback {', `\t\tpath ${specific.flatMap((c) => c.paths).join(' ')}`, '\t\tnot file {path}');
    if (appPaths.length) lines.push(`\t\tnot path ${appPaths.join(' ')}`);
    lines.push('\t}', '\theader @fallback Cache-Control "no-cache"');
  }
  const def = site.cache.find((c) => c.default);
  if (def) {
    lines.push('');
    const others = [...specific.flatMap((c) => c.paths), ...appPaths];
    if (others.length) {
      lines.push(`\t@cachedefault not path ${others.join(' ')}`);
      lines.push(`\theader @cachedefault Cache-Control ${q(def.value)}`);
    } else lines.push(`\theader Cache-Control ${q(def.value)}`);
  }
  return finish();

  // tallykeeper's tracker and events, from the site's own origin. log_skip: Caddy's access log would
  // otherwise keep the visitor IPs that tallykeeper avoids storing.
  function tracker() {
    if (!site.analytics) return;
    lines.push('');
    lines.push('\thandle /_tk/* {');
    lines.push('\t\tlog_skip');
    lines.push(`\t\treverse_proxy 127.0.0.1:${site.analytics}`);
    lines.push('\t}');
  }

  // The headers, the error handler and the redirects every served site gets.
  function finish() {
    if (site.type === 'app' && log.length) lines.push('', ...log);
    lines.push('');
    if (appPaths.length) {
      lines.push(`\t@site not path ${appPaths.join(' ')}`);
      lines.push(...headerBlock('\t', site.headers, [], '@site '));
    } else lines.push(...headerBlock('\t', site.headers));
    // Errors (404 and the like) skip the normal route, so they get the headers here, with an empty body.
    // Not Cache-Control: a cache rule has set that by then, and a file missing for a moment (a page
    // loaded during a deploy) would stay missing in browsers for as long as the rule says.
    const errorHeaders = headerBlock('\t\t', site.headers, ['Cache-Control "no-store"']);
    // With not_found, a 404 has the site's own page; file_server keeps the error's status.
    if (site.notFound) lines.push('', '\thandle_errors 404 {', ...errorHeaders, '\t\trewrite * /404.html', '\t\tfile_server', '\t}');
    lines.push('');
    lines.push('\thandle_errors {');
    lines.push(...errorHeaders);
    lines.push('\t\trespond "" {err.status_code}');
    lines.push('\t}');
    lines.push('}');
    const home = site.live ? `https://${site.domain}` : `http://${site.domain}:${PREVIEW_PORT}`;
    if (site.aliases.length) {
      lines.push('');
      redirectBlock(site.aliases.map(addr), home);
    }
    httpRedirect(`https://${site.domain}`);
    return lines.join('\n') + '\n';
  }
}

function template(domain) {
  return `domain: ${domain}
type: static
live: false          # true once DNS points at the server (then Caddy gets a real certificate)
aliases: [www.${domain}]
spa: false
cache:
  - { default: true, value: "no-cache" }
headers:
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
`;
}

module.exports = { loadSite, listSites, caddyConfig, template, sitePath, validate, SRV, PREVIEW_PORT, DOMAIN };
