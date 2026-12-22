'use strict';
// hostctl site add | config | install | check | releases   and   hostctl deploy | rollback

const fs = require('node:fs');
const path = require('node:path');
const sites = require('../sites');
const deployLib = require('../deploy');
const ssh = require('../ssh');

function add(domain) {
  if (!domain || !sites.DOMAIN.test(domain)) throw new Error('usage: hostctl site add <domain>');
  const file = sites.sitePath(domain);
  if (fs.existsSync(file)) throw new Error(`sites/${domain}/site.yaml exists already`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, sites.template(domain));
  console.log(`Wrote sites/${domain}/site.yaml (live: false). Edit it, then: hostctl deploy ${domain} --dir <build>, hostctl site install ${domain}`);
}

// Writes the site's Caddy config through sitekeeper-caddy (validated as a whole before reload).
function install(domain) {
  const site = sites.loadSite(domain);
  const config = sites.caddyConfig(site);
  const out = ssh.runWithInput(`sudo -n /usr/local/sbin/sitekeeper-caddy install ${domain}`, config);
  process.stdout.write(out);
  console.log(site.live ? `${domain} is served on its real address.` : `${domain} is in preview on the server's 127.0.0.1:${sites.PREVIEW_PORT} (plain HTTP). Check it with: hostctl site check ${domain}`);
}

// The shell script `site remove --files` runs as deploy: deletes /srv/sites/<domain>, but only once no
// Caddy config serves it any more. deploy owns the folder (it made it), so no root step is needed.
function purgeScript(domain) {
  if (!sites.DOMAIN.test(domain || '')) throw new Error(`not a domain: ${domain}`);
  const dir = `${sites.SRV}/${domain}`;
  return [
    'set -eu',
    `if [ -e '/etc/caddy/sites/${domain}.caddy' ]; then echo '${domain} still has a Caddy config; nothing deleted' >&2; exit 1; fi`,
    `if [ ! -e '${dir}' ]; then echo 'no ${dir}; nothing to delete'; exit 0; fi`,
    `if [ -L '${dir}' ] || [ ! -d '${dir}' ]; then echo '${dir} is not a plain folder; nothing deleted' >&2; exit 1; fi`,
    `du -sh -- '${dir}'`,
    `rm -rf -- '${dir}'`,
    `echo 'deleted ${dir}'`,
  ].join('\n');
}

// Takes the site's Caddy config off the server. With --files (deletes data: ask the owner first) it also
// deletes its releases, and only for a site no longer in sites/.
function remove(domain, opts = {}) {
  if (!sites.DOMAIN.test(domain || '')) throw new Error('usage: hostctl site remove <domain> [--files]');
  if (opts.files && fs.existsSync(sites.sitePath(domain))) throw new Error(`sites/${domain}/site.yaml still exists: remove the site from the repo before deleting its files`);
  const hasConfig = ssh.run(`test -e '/etc/caddy/sites/${domain}.caddy' && echo yes || echo no`).trim() === 'yes';
  if (hasConfig) process.stdout.write(ssh.runWithInput(`sudo -n /usr/local/sbin/sitekeeper-caddy remove ${domain}`, ''));
  else if (!opts.files) throw new Error(`${domain} has no Caddy config on the server`);
  if (opts.files) process.stdout.write(ssh.run(purgeScript(domain)));
}

// Fetches paths from the site as served on the server (preview or live), and optionally from
// another origin (--compare live|<url>) to see that both give the same answers.
function check(domain, opts) {
  const site = sites.loadSite(domain);
  // Git Bash rewrites an argument starting with "/" into its install folder ("C:/Program Files/Git/...");
  // undo that, so --paths /,/om/ works there as well as in PowerShell and on Linux.
  const unmangle = (p) => p.replace(/^[A-Za-z]:\/(?:[^,]*\/)?Git(?=\/|$)/, '') || '/';
  const paths = (opts.paths ? String(opts.paths).split(',') : ['/']).map(unmangle).map((p) => (p.startsWith('/') ? p : `/${p}`));
  for (const p of paths) if (!/^[\w./~%-]*$/.test(p)) throw new Error(`odd path ${p}`);
  const port = site.live ? 443 : sites.PREVIEW_PORT;
  // The other origin goes into a shell on the server, so only a plain scheme://host[:port] passes.
  const other = opts.compare && opts.compare !== 'live' ? String(opts.compare).replace(/\/$/, '') : null;
  if (other !== null && !/^https?:\/\/[A-Za-z0-9.-]+(:\d{1,5})?$/.test(other)) throw new Error(`--compare takes "live" or an origin like https://example.com (got "${opts.compare}")`);
  const script = ['set -u', 'f=$(mktemp); h=$(mktemp)'];
  const origins = [['new', `${site.live ? 'https' : 'http'}://${domain}:${port}`, `--resolve ${domain}:${port}:127.0.0.1`]];
  if (opts.compare === 'live') origins.push(['live', `https://${domain}`, '']);
  else if (other) origins.push(['other', other, '']);
  for (const p of paths) {
    for (const [label, base, resolve] of origins) {
      // Emptied first: curl leaves them alone when it gets no answer (its code is then 000).
      script.push(': > "$f"; : > "$h"');
      script.push(`code=$(curl -sk ${resolve} --max-time 20 -D "$h" -o "$f" -w '%{http_code}' '${base}${p}' || true)`);
      script.push(`printf '%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' '${label}' '${p}' "$code" "$(stat -c %s "$f")" "$(sha256sum "$f" | cut -c1-12)" "$(grep -i '^cache-control:' "$h" | cut -d' ' -f2- | tr -d '\\r')" "$(grep -i '^location:' "$h" | cut -d' ' -f2- | tr -d '\\r')"`);
    }
  }
  script.push('rm -f "$f" "$h"');
  const out = ssh.run(script.join('\n') + '\n');
  const rows = out.split('\n').filter(Boolean).map((l) => l.split('\t'));
  let mismatches = 0;
  console.log(`${domain} (${site.live ? 'live' : `preview :${port}`}${origins.length > 1 ? `, compared with ${origins[1][0]}` : ''})`);
  for (const p of paths) {
    const mine = rows.filter((r) => r[1] === p);
    const [n, o] = [mine.find((r) => r[0] === 'new'), mine.find((r) => r[0] !== 'new')];
    const fmt = (r) => `${r[2]} ${String(r[3]).padStart(8)} B ${r[4]}${r[5] ? `  cache: ${r[5]}` : ''}${r[6] ? `  -> ${r[6]}` : ''}`;
    const same = !o || (n[2] !== '000' && n[2] === o[2] && n[4] === o[4] && n[5] === o[5]);
    if (!same) mismatches++;
    console.log(`  ${same ? '  ' : '!!'} ${p}`);
    console.log(`       ${n[0].padEnd(5)} ${fmt(n)}`);
    if (o) console.log(`       ${o[0].padEnd(5)} ${fmt(o)}`);
  }
  if (origins.length > 1) console.log(mismatches ? `  ${mismatches} path(s) differ (status, body or Cache-Control)` : '  All paths match (status, body and Cache-Control).');
  if (mismatches) process.exitCode = 1;
}

// Releases belong to static sites; a redirect has no files.
function staticSite(domain) {
  const site = sites.loadSite(domain);
  if (site.type !== 'static') throw new Error(`${domain} is a ${site.type} site: it has no files to deploy`);
  return site;
}

function showReleases(domain) {
  staticSite(domain);
  const { current, list } = deployLib.releases(domain);
  if (!list.length) return console.log(`${domain}: no releases yet`);
  console.log(`${domain}: current ${current}`);
  for (const r of list) console.log(`  ${r.current ? '*' : ' '} ${r.name}  ${r.files} files, ${r.size}${r.complete ? '' : '  (an upload that never finished)'}`);
}

async function deploy([domain], opts) {
  if (!domain || !opts.dir || opts.dir === true) throw new Error('usage: hostctl deploy <domain> --dir <build folder>');
  staticSite(domain);
  await deployLib.deploy(domain, path.resolve(String(opts.dir)));
}

function rollback([domain], opts) {
  if (!domain) throw new Error('usage: hostctl rollback <domain> [--to <release>]');
  staticSite(domain);
  const r = deployLib.rollback(domain, opts.to);
  console.log(`${domain}: live release ${r.from} -> ${r.to}`);
}

async function site([sub, domain], opts) {
  switch (sub) {
    case 'add': return add(domain);
    case 'config': return process.stdout.write(sites.caddyConfig(sites.loadSite(domain)));
    case 'install': return install(domain);
    case 'remove': return remove(domain, opts);
    case 'check': return check(domain, opts);
    case 'releases': return showReleases(domain);
    default: throw new Error('usage: hostctl site add|config|install|remove|check|releases <domain>');
  }
}

module.exports = { site, deploy, rollback, purgeScript };
