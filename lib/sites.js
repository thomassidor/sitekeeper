'use strict';
// sites/<domain>/site.yaml, and the Caddy config generated from it.
//
//   domain: example.com
//   type: static
//   live: false            # false: preview on the server's 127.0.0.1:8080, plain HTTP (only the server
//                          # can reach it); true: the real address with a real certificate
//   aliases: [www.example.com]     # 301 to https://<domain>{uri}
//   spa: false             # true: unknown paths get /index.html
//   cache:                 # first match wins; paths are Caddy path matchers
//     - { paths: ["/assets/*"], value: "public, max-age=31536000, immutable" }
//     - { default: true, value: "no-cache" }
//   headers: { X-Content-Type-Options: nosniff }
//
// A domain that only redirects (no files, no deploys):
//   domain: example.net
//   type: redirect
//   to: https://example.com        # every path goes to <to>{uri} with a 301
//   aliases: [www.example.net]     # redirect the same way

const fs = require('node:fs');
const path = require('node:path');
const YAML = require('yaml');

const SITES_DIR = path.join(__dirname, '..', 'sites');
const SRV = '/srv/sites';
const PREVIEW_PORT = 8080;
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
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
  return validate(YAML.parse(fs.readFileSync(file, 'utf8')), domain);
}

function validate(doc, domain) {
  if (doc.domain !== domain) throw new Error(`sites/${domain}/site.yaml: domain is "${doc.domain}"`);
  if (doc.type !== 'static' && doc.type !== 'redirect') throw new Error(`${domain}: type must be static or redirect`);
  const aliases = doc.aliases || [];
  for (const a of aliases) if (!DOMAIN.test(a)) throw new Error(`${domain}: alias "${a}" is not a domain`);
  if (doc.type === 'redirect') {
    const m = /^https:\/\/([a-z0-9.-]+)$/.exec(doc.to || '');
    if (!m || !DOMAIN.test(m[1])) throw new Error(`${domain}: to must be https://<domain>, with no path (got "${doc.to}")`);
    for (const k of ['spa', 'cache', 'headers']) if (doc[k] !== undefined) throw new Error(`${domain}: a redirect has no ${k}`);
    return { domain, type: 'redirect', live: !!doc.live, aliases, to: doc.to };
  }
  const cache = doc.cache || [];
  for (const c of cache) {
    if (!c.value || (!c.default && !(c.paths || []).length)) throw new Error(`${domain}: each cache rule needs value and paths (or default: true)`);
    for (const p of c.paths || []) if (!/^[\w*./-]+$/.test(p)) throw new Error(`${domain}: cache path "${p}" has odd characters`);
    if (!plainValue(String(c.value))) throw new Error(`${domain}: cache value "${c.value}" is not allowed`);
  }
  const headers = doc.headers || {};
  for (const [k, v] of Object.entries(headers)) {
    if (!/^[A-Za-z0-9-]+$/.test(k) || !plainValue(String(v))) throw new Error(`${domain}: header ${k} is not allowed`);
  }
  return { domain, type: 'static', live: !!doc.live, aliases, spa: !!doc.spa, cache, headers, root: `${SRV}/${domain}/current` };
}

const q = (s) => `"${String(s).replace(/"/g, '\\"')}"`;

// Access logs (live sites only; preview traffic is our own): JSON, one file per site in
// /var/log/caddy, rolled by Caddy itself and kept 14 days. Caddy leaves Cookie and Authorization
// headers out of them. Only root and caddy can read them.
const LOG_KEEP = { size: '10MiB', count: 5, days: '14d' };
const logPath = (domain) => `/var/log/caddy/${domain}.access.log`;
function logBlock(domain, indent = '\t') {
  return [
    `${indent}log {`,
    `${indent}\toutput file ${logPath(domain)} {`,
    `${indent}\t\troll_size ${LOG_KEEP.size}`,
    `${indent}\t\troll_keep ${LOG_KEEP.count}`,
    `${indent}\t\troll_keep_for ${LOG_KEEP.days}`,
    `${indent}\t}`,
    `${indent}}`,
  ];
}

// The Caddyfile block(s) for one site.
function caddyConfig(site) {
  // Preview: plain HTTP on 127.0.0.1 only. No certificate policy, so it can share a hostname with
  // a live site (Caddy refuses one hostname with both a real and an internal certificate).
  const addr = (host) => (site.live ? host : `http://${host}:${PREVIEW_PORT}`);
  const bind = site.live ? null : '\tbind 127.0.0.1';
  const log = site.live ? logBlock(site.domain) : [];
  const lines = [];
  // A block that only redirects every path, without a Server header.
  const redirectBlock = (hosts, to) => {
    lines.push(`${hosts.join(', ')} {`);
    if (bind) lines.push(bind);
    lines.push(...log);
    lines.push('\theader -Server');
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
    redirectBlock([site.domain, ...site.aliases].map(addr), site.to);
    httpRedirect(site.to);
    return lines.join('\n') + '\n';
  }
  lines.push(`${addr(site.domain)} {`);
  if (bind) lines.push(bind);
  lines.push(`\troot * ${site.root}`);
  lines.push('\tencode zstd gzip');
  if (site.spa) lines.push('\ttry_files {path} /index.html');
  lines.push('\tfile_server');
  if (log.length) lines.push('', ...log);
  const specific = site.cache.filter((c) => !c.default);
  specific.forEach((c, i) => {
    // Each rule excludes the earlier ones, so the first match wins.
    const earlier = specific.slice(0, i).flatMap((e) => e.paths);
    lines.push('');
    lines.push(`\t@cache${i} {`);
    lines.push(`\t\tpath ${c.paths.join(' ')}`);
    if (earlier.length) lines.push(`\t\tnot path ${earlier.join(' ')}`);
    lines.push('\t}');
    lines.push(`\theader @cache${i} Cache-Control ${q(c.value)}`);
  });
  const def = site.cache.find((c) => c.default);
  if (def) {
    lines.push('');
    if (specific.length) {
      lines.push(`\t@cachedefault not path ${specific.flatMap((c) => c.paths).join(' ')}`);
      lines.push(`\theader @cachedefault Cache-Control ${q(def.value)}`);
    } else lines.push(`\theader Cache-Control ${q(def.value)}`);
  }
  const headerBlock = (indent) => [
    `${indent}header {`,
    ...Object.entries(site.headers).map(([k, v]) => `${indent}\t${k} ${q(v)}`),
    `${indent}\t-Server`,
    `${indent}}`,
  ];
  lines.push('');
  lines.push(...headerBlock('\t'));
  // Errors (404 and the like) skip the normal route, so they get the headers here, with an empty body.
  lines.push('');
  lines.push('\thandle_errors {');
  lines.push(...headerBlock('\t\t'));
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

module.exports = { logPath, loadSite, listSites, caddyConfig, template, sitePath, validate, SRV, PREVIEW_PORT, DOMAIN };
