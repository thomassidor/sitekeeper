'use strict';
// hostctl site add | config | install | live | check | releases   and   hostctl deploy | rollback

const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const sites = require('../sites');
const deployLib = require('../deploy');
const dnswire = require('../dnswire');
const ssh = require('../ssh');

function add(domain) {
  if (!domain || !sites.DOMAIN.test(domain)) throw new Error('usage: hostctl site add <domain>');
  const file = sites.sitePath(domain);
  if (fs.existsSync(file)) throw new Error(`sites/${domain}/site.yaml exists already`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, sites.template(domain));
  console.log(`Wrote sites/${domain}/site.yaml (live: false).
Next:
  hostctl deploy ${domain} --dir <folder>   upload the site's files
  hostctl site install ${domain}            serve them, only on the server itself (a preview)
  hostctl site live ${domain}               put it on its real address, once its DNS points at the server`);
}

// Writes the site's Caddy config through sitekeeper-caddy (validated as a whole before reload).
function install(domain) {
  const site = sites.loadSite(domain);
  const config = sites.caddyConfig(site);
  const out = ssh.runWithInput(`sudo -n /usr/local/sbin/sitekeeper-caddy install ${domain}`, config);
  process.stdout.write(out);
  console.log(site.live ? `${domain} is served on its real address.` : `${domain} is in preview on the server's 127.0.0.1:${sites.PREVIEW_PORT} (plain HTTP). Check it with: hostctl site check ${domain}`);
}

// Every spelling of an IPv6 address is one address.
const plainIp = (ip) => (net.isIPv6(ip) ? new URL(`http://[${ip}]`).hostname : ip);

// Where a name goes, as the internet sees it: { right, says }. right: to this server, over IPv4 and, if the
// name has IPv6 addresses, over IPv6 too (Let's Encrypt asks there first).
async function pointsHere(name, srv) {
  const values = async (type) => (await dnswire.query(name, type)).answer.filter((r) => r.type === type).map((r) => r.value);
  const [v4, v6] = [await values('A'), await values('AAAA')];
  const right = v4.length > 0 && v4.every((ip) => ip === srv.ipv4) && v6.every((ip) => srv.ipv6 && plainIp(ip) === plainIp(srv.ipv6));
  return { right, says: [...v4, ...v6].join(', ') || 'nowhere' };
}

// One GET / from the server's own address, whatever this machine's DNS still remembers. A certificate that
// isn't valid is an error.
function fetchFrom(ip, domain) {
  return new Promise((resolve, reject) => {
    const req = https.get({ host: ip, servername: domain, path: '/', agent: false, timeout: 15000, headers: { Host: domain, 'User-Agent': 'hostctl' } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('no answer within 15 seconds')));
    req.on('error', reject);
  });
}

// Puts a site on its real address: checks that its DNS points at the server (Let's Encrypt asks there before
// it gives a certificate), writes live: true in its site.yaml, installs it and waits for https to answer.
async function live(domain, { wait = 180 } = {}) {
  const site = sites.loadSite(domain);
  const srv = require('./server').loadServer();
  if (site.type === 'static' && deployLib.releases(domain).current === 'none') throw new Error(`${domain} has no files on the server yet: hostctl deploy ${domain} --dir <folder>`);
  const main = await pointsHere(domain, srv);
  if (!main.right) throw new Error(`${domain} goes to ${main.says}, not (only) to your server, ${[srv.ipv4, srv.ipv6].filter(Boolean).join(' and ')}, so nothing was changed. After a change of DNS or nameservers this takes from minutes to a day or two. "hostctl dns plan" shows whether Hetzner has your records, "hostctl dns delegation <domain>" which nameservers the registry has`);
  for (const a of site.aliases) {
    const to = await pointsHere(a, srv);
    if (!to.right) console.log(`Note: ${a} goes to ${to.says}, not to your server, so it won't work until its DNS does (or take it out of aliases in sites/${domain}/site.yaml).`);
  }
  const file = sites.sitePath(domain);
  const before = fs.readFileSync(file, 'utf8');
  if (!site.live) {
    const after = /^live:/m.test(before) ? before.replace(/^live: *false\b/m, 'live: true') : `${before.replace(/\n*$/, '\n')}live: true\n`;
    fs.writeFileSync(file, after);
    try {
      if (!sites.loadSite(domain).live) throw new Error(`write "live: true" in sites/${domain}/site.yaml, then run this again`);
      install(domain);
    } catch (e) {
      fs.writeFileSync(file, before);
      throw e;
    }
    console.log(`(live: true is in sites/${domain}/site.yaml now)`);
  } else install(domain);
  process.stdout.write(`Waiting for https://${domain}/ and its certificate ...`);
  const until = Date.now() + wait * 1000;
  for (;;) {
    try {
      const status = await fetchFrom(srv.ipv4, domain);
      console.log(` it answers (${status}).`);
      return;
    } catch (e) {
      if (Date.now() > until) {
        console.log('');
        throw new Error(`https://${domain}/ doesn't answer properly yet (${e.message}). Caddy keeps asking Let's Encrypt for the certificate, so look again in ten minutes. If it still fails then: ports 80 and 443 must be open in the Cloud Firewall (hostctl server plan), and a CAA record of the domain, if any, must allow letsencrypt.org`);
      }
      process.stdout.write('.');
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

// Takes the site's Caddy config off the server. With --files (deletes data: ask the owner first) it also
// deletes its releases, and only for a site no longer in sites/.
function remove(domain, opts) {
  if (!sites.DOMAIN.test(domain || '')) throw new Error('usage: hostctl site remove <domain> [--files]');
  if (opts.files && fs.existsSync(sites.sitePath(domain))) throw new Error(`sites/${domain}/site.yaml still exists: remove the site from the repo before deleting its files`);
  const hasConfig = ssh.run(`test -e '/etc/caddy/sites/${domain}.caddy' && echo yes || echo no`).trim() === 'yes';
  if (hasConfig) process.stdout.write(ssh.runWithInput(`sudo -n /usr/local/sbin/sitekeeper-caddy remove ${domain}`, ''));
  else if (!opts.files) throw new Error(`${domain} has no Caddy config on the server`);
  if (opts.files) {
    // Refused by the helper while a Caddy config still serves it.
    process.stdout.write(ssh.run(`${deployLib.helper('purge', domain)}\n`));
    ssh.run(`rm -rf -- ${deployLib.UPLOADS}/${domain}\n`);
  }
}

// Fetches paths from the site as served on the server (preview or live), and optionally from
// another origin (--compare live|<url>) to see that both give the same answers.
function check(domain, opts) {
  const site = sites.loadSite(domain);
  // Git Bash rewrites an argument starting with "/" into its install folder ("C:/Program Files/Git/...");
  // undo that, so --paths /,/om/ works there as well as in PowerShell and on Linux.
  const unmangle = (p) => p.replace(/^[A-Za-z]:\/(?:[^,]*\/)?Git(?=\/|$)/, '') || '/';
  const paths = (opts.paths ? opts.paths.split(',') : ['/']).map(unmangle).map((p) => (p.startsWith('/') ? p : `/${p}`));
  for (const p of paths) if (!/^[\w./~%-]*$/.test(p)) throw new Error(`odd path ${p}`);
  const port = site.live ? 443 : sites.PREVIEW_PORT;
  // The other origin goes into a shell on the server, so only a plain scheme://host[:port] passes.
  const other = opts.compare && opts.compare !== 'live' ? opts.compare.replace(/\/$/, '') : null;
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
  if (!domain || !opts.dir) throw new Error('usage: hostctl deploy <domain> --dir <build folder> [--dry-run]');
  const site = staticSite(domain);
  const dir = path.resolve(opts.dir);
  if (site.notFound && !fs.existsSync(path.join(dir, '404.html'))) throw new Error(`${dir} has no 404.html, the page that not_found in sites/${domain}/site.yaml shows`);
  await deployLib.deploy(domain, dir, { dryRun: opts['dry-run'] });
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
    case 'live': if (!domain) throw new Error('usage: hostctl site live <domain>'); return live(domain);
    case 'remove': return remove(domain, opts);
    case 'check': return check(domain, opts);
    case 'releases': return showReleases(domain);
    default: throw new Error('usage: hostctl site add|config|install|live|remove|check|releases <domain>');
  }
}

module.exports = { site, deploy, rollback, add, install, live, fetchFrom };
