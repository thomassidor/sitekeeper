'use strict';
// What counts as healthy. Pure functions from what was found to results; lib/commands/health.js does
// the asking. A result is { level: 'ok' | 'warn' | 'fail', area, text }:
//   fail = something is broken or about to be; warn = look at it, or it couldn't be checked.

const fs = require('node:fs');
const path = require('node:path');

const DAY = 24 * 3600 * 1000;
// The apps' databases are backed up at 02:00 (sitekeeper-app-backup.timer): a day apart, 25 hours when
// the clocks change, plus the timer's random delay. Over this, a night was missed.
const BACKUP_LATE = 30 * 3600 * 1000;
// Where copies of them are fetched, once a night too, the one there is up to a day and some hours old just
// before the next is made. Over this, a night was missed.
const OFFSITE_LATE = 36 * 3600 * 1000;
const result = (level, area, text) => ({ level, area, text });
const days = (ms) => Math.floor(ms / DAY);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const isoDay = (d) => d.toISOString().slice(0, 10);
const age = (ms) => (ms < 2 * DAY ? plural(Math.round(ms / 3600000), 'hour') : plural(days(ms), 'day'));

// Caddy and acme.sh renew with about a third of a certificate's life left. Judged by share of its
// life rather than days, so it stays right if certificates get shorter.
function cert(area, name, { validFrom, validTo }, now) {
  const [from, to] = [new Date(validFrom), new Date(validTo)];
  if (isNaN(from) || isNaN(to)) return result('warn', area, `${name}: couldn't read the certificate's dates`);
  const left = to - now;
  const share = left / (to - from);
  if (left <= 0) return result('fail', area, `${name}: the certificate expired on ${isoDay(to)}`);
  const text = `${name}: certificate valid to ${isoDay(to)} (${plural(days(left), 'day')})`;
  if (share < 0.1) return result('fail', area, `${text}, not renewed`);
  if (share < 0.25) return result('warn', area, `${text}, should have renewed by now`);
  return result('ok', area, text);
}

// One https answer from a name a site should answer on. `expect` is { redirect: url } or { page: true },
// with `path` the path asked for ('/' unless an app names its health path) and `under` the path of the site
// that is an app, if it's about one.
function siteAnswer(host, expect, got, addresses) {
  const at = `https://${host}${expect.under || ''}`;
  if (got.error) return result('fail', 'sites', `${at}: ${got.error}`);
  if (!addresses.includes(got.address)) return result('fail', 'sites', `${at}: answered by ${got.address}, which isn't the server`);
  if (expect.redirect) {
    return got.status === 301 && got.location === expect.redirect
      ? result('ok', 'sites', `${at}: redirects to ${expect.redirect}`)
      : result('fail', 'sites', `${at}: ${got.status}${got.location ? ` to ${got.location}` : ''}, expected a 301 to ${expect.redirect}`);
  }
  // A status site has no page: its file is at a secret path. / is a 403 (Caddy may not list
  // /srv/status, which is 711) and every other path a 404.
  if (expect.status) {
    return got.status === expect.status
      ? result('ok', 'sites', `${at}: answers (${got.status} without the status file's path)`)
      : result('fail', 'sites', `${at}: answers ${got.status}, expected ${expect.status}`);
  }
  if (got.status !== 200) return result('fail', 'sites', `${at}: answers ${got.status}`);
  if (!got.bytes) return result('fail', 'sites', `${at}: the page is empty`);
  return result('ok', 'sites', `${at}: answers`);
}

// The names a live site answers on, and what each should do.
function siteNames(site) {
  const home = site.type === 'redirect' ? site.to : `https://${site.domain}`;
  return [
    { host: site.domain, expect: site.type === 'redirect' ? { redirect: `${home}/` } : site.type === 'status' ? { status: 403 } : { page: true, path: site.healthPath || '/' } },
    // A static site's paths that are apps: each app's health path, under its path.
    ...(site.apps || []).map((a) => ({ host: site.domain, expect: { page: true, path: a.healthPath, under: a.path } })),
    ...site.aliases.map((host) => ({ host, expect: { redirect: `${home}/` } })),
  ];
}

// Registries that tell nobody when a domain expires. Its registrar knows.
const NO_EXPIRY = ['at', 'be', 'ch', 'de', 'eu', 'li', 'nl', 'no'];

// A domain's record at the registry: expiry, nameservers, transfer lock.
function domain(name, w, hetznerNs, now) {
  const out = [];
  const tld = name.split('.').pop();
  const expires = w.expires ? new Date(w.expires) : null;
  if (!expires && NO_EXPIRY.includes(tld)) out.push(result('ok', 'domains', `${name}: registered (.${tld}'s registry doesn't say until when: your registrar does)`));
  else if (!expires || isNaN(expires)) out.push(result('warn', 'domains', `${name}: the registry's answer has no expiry date`));
  else {
    const left = expires - now;
    const text = left > 0 ? `${name}: registered to ${isoDay(expires)} (${plural(days(left), 'day')})` : `${name}: expired on ${isoDay(expires)}`;
    out.push(result(left < 14 * DAY ? 'fail' : left < 45 * DAY ? 'warn' : 'ok', 'domains', text));
  }

  const clean = (list) => list.map((n) => n.toLowerCase().replace(/\.$/, '')).sort();
  const [have, want] = [clean(w.nameservers || []), clean(hetznerNs)];
  if (!have.length) out.push(result('warn', 'domains', `${name}: the registry's answer has no nameservers`));
  else if (have.join() !== want.join()) out.push(result('fail', 'domains', `${name}: nameservers are ${have.join(', ')}, not Hetzner's`));
  // Hetzner doesn't sign zones, so a signed delegation would make the whole domain fail.
  if (w.dnssec && !/^(unsigned|no\b)/i.test(w.dnssec)) out.push(result('fail', 'domains', `${name}: DNSSEC is on at the registry ("${w.dnssec}"), and Hetzner doesn't sign zones`));

  const status = (w.status || []).map((s) => s.toLowerCase());
  const bad = status.filter((s) => /hold|redemption|pendingdelete|deactivated|suspend/.test(s));
  if (bad.length) out.push(result('fail', 'domains', `${name}: status ${bad.join(', ')}`));
  if (/\.(com|net)$/.test(name) && !status.includes('clienttransferprohibited')) out.push(result('warn', 'domains', `${name}: the transfer lock is off`));
  return out;
}

// dns/<zone>.yaml against Hetzner (changes as zones.diff gives them).
function zone(name, remote, changes) {
  if (!remote) return result('fail', 'dns', `${name}: the zone isn't at Hetzner`);
  if (changes.length) return result('warn', 'dns', `${name}: ${plural(changes.length, 'difference')} from dns/${name}.yaml (see "hostctl dns plan ${name}")`);
  return result('ok', 'dns', `${name}: records match the file`);
}

// The server as Hetzner's API sees it. `planned` as changesFor in commands/server.js gives them.
function hetznerServer(server, planned) {
  const others = planned.filter((c) => c.op === 'other_firewall');
  const changes = planned.filter((c) => c.op !== 'other_firewall');
  return [
    server.status === 'running' ? result('ok', 'server', `${server.name} is running`) : result('fail', 'server', `${server.name} is ${server.status}`),
    changes.length
      ? result('warn', 'server', `${plural(changes.length, 'setting')} differ from server.yaml: ${changes.map((c) => c.op).join(', ')} (see "hostctl server plan")`)
      : result('ok', 'server', 'firewall, backups and protection as in server.yaml'),
    ...others.map((c) => result('warn', 'server', `another Cloud Firewall is attached to it, "${c.firewall.name}", and what it lets in adds to server.yaml's (see "hostctl server plan")`)),
  ];
}

// Hetzner makes one image a day, if it's asked to.
function backups(images, serverId, now, on = true) {
  if (!on) return result('ok', 'server', 'no Hetzner backups, as in server.yaml');
  const mine = images.filter((i) => i.type === 'backup' && (i.created_from?.id === serverId || i.bound_to === serverId) && i.status === 'available');
  if (!mine.length) return result('fail', 'server', 'there is no finished backup');
  const newest = Math.max(...mine.map((i) => +new Date(i.created)));
  const old = now - newest;
  const text = `newest backup is ${age(old)} old (${mine.length} kept)`;
  return result(old > 4 * DAY ? 'fail' : old > 1.5 * DAY ? 'warn' : 'ok', 'server', text);
}

// What the server knows about itself: server/sbin/sitekeeper-facts, run over ssh as deploy (and by
// sitekeeper-status on the server), read-only. It prints "key<TAB>value" lines for serverFacts(); an item
// that can't be read has no value, which the checks below report as not checked. Its UNITS line names the
// services that must be running.
const SERVER_SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-facts'), 'utf8');
const UNITS = /^UNITS="([^"]*)"$/m.exec(SERVER_SCRIPT)[1].split(' ');

function serverFacts(text) {
  const facts = { failed: [], units: {}, appBackups: [] };
  for (const line of text.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const [key, value] = [line.slice(0, tab), line.slice(tab + 1).trim()];
    if (!value) continue;
    if (key === 'failed') facts.failed.push(value);
    else if (key === 'appbackup') { const [app, state, when] = value.split(' '); facts.appBackups.push({ app, state, when }); }
    else if (key === 'unit') { const [u, state] = value.split(' '); facts.units[u] = state; }
    else facts[key] = value;
  }
  return facts;
}

function serverInside(f) {
  const out = [];
  const add = (level, text) => out.push(result(level, 'server', text));
  const number = (v) => (/^\d+$/.test(v ?? '') ? Number(v) : null);
  const unchecked = (what) => add('warn', `${what}: couldn't be checked`);
  const now = number(f.now);

  for (const [key, label] of [['disk', 'disk'], ['inodes', 'number of files on disk']]) {
    const used = number(f[key]);
    if (used === null) unchecked(label);
    else add(used >= 90 ? 'fail' : used >= 80 ? 'warn' : 'ok', `${label}: ${used}% used`);
  }
  const free = number(f.memory);
  if (free === null) unchecked('memory');
  else add(free < 10 ? 'warn' : 'ok', `memory: ${free}% free`);

  for (const u of UNITS) {
    const state = f.units[u];
    if (!state) unchecked(u);
    else if (state !== 'active') add('fail', `${u} is ${state}`);
  }
  const failed = f.failed.filter((u) => f.units[u.replace(/\.service$/, '')] === undefined);
  if (failed.length) add('warn', `failed on the server: ${failed.join(', ')}`);
  else if (Object.values(f.units).length && Object.values(f.units).every((s) => s === 'active')) add('ok', 'all services running');

  const upgraded = number(f.upgraded);
  const pending = f.pending?.match(/^(\d+);(\d+)$/);
  const waiting = pending ? `${plural(Number(pending[1]), 'update')} waiting, ${pending[2]} for security` : 'updates waiting: unknown';
  if (upgraded === null || now === null) unchecked('automatic updates');
  else {
    const old = (now - upgraded) * 1000;
    add(old > 7 * DAY ? 'fail' : old > 3 * DAY ? 'warn' : 'ok', `automatic updates last succeeded ${age(old)} ago (${waiting})`);
  }
  const reboot = number(f.reboot);
  if (reboot !== null && now !== null) {
    const old = (now - reboot) * 1000;
    if (old > 2 * DAY) add('warn', `a reboot has been pending for ${age(old)}`);
    else add('ok', 'a reboot is pending, planned for 04:30');
  }
  if (f.ntp === 'no') add('warn', 'the clock is not synchronized');
  else if (!f.ntp) unchecked('clock');

  const links = f.links?.match(/^read(\d+)$/);
  if (!links) unchecked('symlinks in the sites\' files');
  else if (Number(links[1])) add('fail', `${plural(Number(links[1]), 'symlink')} in the sites' files: someone else may have put ${links[1] === '1' ? 'it' : 'them'} there`);
  const current = f.current?.match(/^read(\d+)$/);
  if (!current) unchecked('where the sites\' current releases point');
  else if (Number(current[1])) add('fail', `${plural(Number(current[1]), 'site')} with a current (or site folder) that isn't one of its own releases: Caddy may be serving files from elsewhere`);

  // The states are the ones sitekeeper-app backup-ages prints. A new database (or an app just deployed)
  // has until its first night to be backed up.
  if (f.backups !== 'read') unchecked('the apps\' database backups');
  for (const { app, state, when } of f.appBackups) {
    const since = number(when);
    const old = (now - since) * 1000;
    const late = old > (/copied$/.test(state) ? OFFSITE_LATE : BACKUP_LATE);
    if (!since || now === null) unchecked(`app ${app}'s database backups`);
    else if (state === 'kept') add(late ? 'warn' : 'ok', `app ${app}'s newest database backup is ${age(Math.max(old, 0))} old`);
    else if (state === 'none') add(late ? 'warn' : 'ok', `app ${app}'s database has no backup${late ? '' : ' yet: it\'s new'}`);
    else if (state === 'nofile') add(late ? 'warn' : 'ok', `app ${app}'s database isn't there to back up${late ? '' : ' yet: the app was just deployed'}`);
    else if (state === 'copied') add(late ? 'warn' : 'ok', `app ${app}'s newest copy outside the server is ${age(Math.max(old, 0))} old`);
    else if (state === 'uncopied') add(late ? 'warn' : 'ok', `app ${app} has no copy outside the server${late ? '' : ' yet'}`);
    else unchecked(`app ${app}'s database backups`);
  }
  return out;
}

// The apps installed on the server against the ones in server/apps (names): one taken out of the
// configuration stays installed, running and backed up until it's removed.
function installedApps(f, names) {
  const [read, ...there] = (f.installed || '').split(' ');
  if (read !== 'read') return [result('warn', 'server', 'the apps on the server: couldn\'t be checked')];
  const extra = there.filter((a) => !names.includes(a));
  if (!extra.length) return [result('ok', 'server', 'no app on the server that isn\'t in server/apps')];
  return extra.map((a) => result('warn', 'server', `app ${a} is on the server but not in server/apps (hostctl app remove ${a} shows what removing it does)`));
}

// Ports at home that should stay closed to the internet, tried from the server: nas_closed_ports in server.yaml,
// these if it isn't set.
const HOME_PORTS = [80, 443, 5001];
const homeScript = (host, ports = HOME_PORTS) => `set -u
ip=$(dig +short +time=4 +tries=2 ${host} A | grep -E '^[0-9.]+$' | head -n 1)
echo "ip $ip"
[ -n "$ip" ] || exit 0
for port in ${ports.join(' ')}; do
  if timeout 4 bash -c "</dev/tcp/$ip/$port" 2>/dev/null; then echo "open $port"; else echo "closed $port"; fi
done
`;
function homePorts(text, ports = HOME_PORTS) {
  const seen = new Map([...text.matchAll(/^(open|closed) (\d+)$/gm)].map((m) => [Number(m[2]), m[1]]));
  if (ports.some((p) => !seen.has(p))) return result('warn', 'nas', 'whether home is closed to the internet: couldn\'t be checked');
  const open = ports.filter((p) => seen.get(p) === 'open');
  if (open.length) return result('warn', 'nas', `home answers the internet on port ${open.join(', ')}, which should be closed (if it's meant to be open: nas_closed_ports in server.yaml)`);
  return result('ok', 'nas', `port${ports.length === 1 ? '' : 's'} ${ports.join(', ')} at home ${ports.length === 1 ? 'is' : 'are'} closed to the internet`);
}

module.exports = { result, UNITS, cert, siteAnswer, siteNames, domain, zone, hetznerServer, backups, SERVER_SCRIPT, serverFacts, serverInside, installedApps, HOME_PORTS, homeScript, homePorts };
