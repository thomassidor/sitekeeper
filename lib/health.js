'use strict';
// What counts as healthy. Pure functions from what was found to results; lib/commands/health.js does
// the asking. A result is { level: 'ok' | 'warn' | 'fail', area, text }:
//   fail = something is broken or about to be; warn = look at it, or it couldn't be checked.

const DAY = 24 * 3600 * 1000;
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
// with `path` the path asked for ('/' unless an app names its health path).
function siteAnswer(host, expect, got, addresses) {
  if (got.error) return result('fail', 'sites', `https://${host}: ${got.error}`);
  if (!addresses.includes(got.address)) return result('fail', 'sites', `https://${host}: answered by ${got.address}, which isn't the server`);
  if (expect.redirect) {
    return got.status === 301 && got.location === expect.redirect
      ? result('ok', 'sites', `https://${host}: redirects to ${expect.redirect}`)
      : result('fail', 'sites', `https://${host}: ${got.status}${got.location ? ` to ${got.location}` : ''}, expected a 301 to ${expect.redirect}`);
  }
  if (got.status !== 200) return result('fail', 'sites', `https://${host}: answers ${got.status}`);
  if (!got.bytes) return result('fail', 'sites', `https://${host}: the page is empty`);
  return result('ok', 'sites', `https://${host}: answers`);
}

// The names a live site answers on, and what each should do.
function siteNames(site) {
  const home = site.type === 'redirect' ? site.to : `https://${site.domain}`;
  return [
    { host: site.domain, expect: site.type === 'redirect' ? { redirect: `${home}/` } : { page: true, path: site.healthPath || '/' } },
    ...site.aliases.map((host) => ({ host, expect: { redirect: `${home}/` } })),
  ];
}

// A domain's record at the registry: expiry, nameservers, transfer lock.
function domain(name, w, hetznerNs, now) {
  const out = [];
  const expires = w.expires ? new Date(w.expires) : null;
  if (!expires || isNaN(expires)) out.push(result('warn', 'domains', `${name}: the registry's answer has no expiry date`));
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

// The server as Hetzner's API sees it. `changes` as changesFor in commands/server.js gives them.
function hetznerServer(server, changes) {
  return [
    server.status === 'running' ? result('ok', 'server', `${server.name} is running`) : result('fail', 'server', `${server.name} is ${server.status}`),
    changes.length
      ? result('warn', 'server', `${plural(changes.length, 'setting')} differ from server.yaml: ${changes.map((c) => c.op).join(', ')} (see "hostctl server plan")`)
      : result('ok', 'server', 'firewall, backups and protection as in server.yaml'),
  ];
}

// Hetzner makes one image a day.
function backups(images, serverId, now) {
  const mine = images.filter((i) => i.type === 'backup' && (i.created_from?.id === serverId || i.bound_to === serverId) && i.status === 'available');
  if (!mine.length) return result('fail', 'server', 'there is no finished backup');
  const newest = Math.max(...mine.map((i) => +new Date(i.created)));
  const old = now - newest;
  const text = `newest backup is ${age(old)} old (${mine.length} kept)`;
  return result(old > 4 * DAY ? 'fail' : old > 1.5 * DAY ? 'warn' : 'ok', 'server', text);
}

// Runs on the server as deploy, read-only. Prints "key<TAB>value" lines for serverFacts().
// An item that can't be read prints nothing, which the checks below report as not checked.
const UNITS = ['caddy', 'ssh', 'ufw', 'unattended-upgrades', 'apt-daily-upgrade.timer', 'sitekeeper-docker-metadata'];
const SERVER_SCRIPT = `export LC_ALL=C
now=$(date +%s)
p() { printf '%s\\t%s\\n' "$1" "$2"; }
p now "$now"
p disk "$(df -P / | awk 'NR==2 {sub("%","",$5); print $5}')"
p inodes "$(df -Pi / | awk 'NR==2 {sub("%","",$5); print $5}')"
p memory "$(awk '/^MemTotal/ {t=$2} /^MemAvailable/ {a=$2} END {if (t) printf "%d", a*100/t}' /proc/meminfo)"
p up "$(awk '{printf "%d", $1}' /proc/uptime)"
for u in $(systemctl --failed --plain --no-legend | awk '{print $1}'); do p failed "$u"; done
for u in ${UNITS.join(' ')}; do p unit "$u $(systemctl is-active "$u")"; done
p ntp "$(timedatectl show -p NTPSynchronized --value)"
# apt touches this stamp only when an upgrade run succeeded.
p upgraded "$(stat -c %Y /var/lib/apt/periodic/upgrade-stamp 2>/dev/null)"
p pending "$(/usr/lib/update-notifier/apt-check 2>&1 | grep -E '^[0-9]+;[0-9]+$')"
[ -e /var/run/reboot-required ] && p reboot "$(stat -c %Y /var/run/reboot-required)"
# A symlink in a release could make Caddy serve files from outside it. hostctl never uploads one.
links=$(find /srv/sites/*/releases -type l 2>/dev/null) && found=read || found=
p links "$found$(printf '%s' "$links" | grep -c .)"
# current is a symlink deploy may change (Caddy serves it): it must name one of the site's own releases,
# in a plain site folder. Pointed elsewhere, at /var/lib/caddy say, Caddy would serve its own keys.
odd=0
for d in /srv/sites/*; do
  [ -e "$d" ] || [ -L "$d" ] || continue
  if [ -L "$d" ] || [ ! -d "$d" ]; then odd=$((odd + 1)); continue; fi
  [ -e "$d/current" ] || [ -L "$d/current" ] || continue
  t=$(readlink "$d/current" || true)
  if [ ! -L "$d/current" ] || ! [[ "$t" =~ ^releases/[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-[0-9]{2}Z$ ]] \
     || [ -L "$d/$t" ] || [ ! -d "$d/$t" ]; then odd=$((odd + 1)); fi
done
p current "read$odd"
`;

function serverFacts(text) {
  const facts = { failed: [], units: {} };
  for (const line of text.split('\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const [key, value] = [line.slice(0, tab), line.slice(tab + 1).trim()];
    if (!value) continue;
    if (key === 'failed') facts.failed.push(value);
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
  return out;
}

// Ports at home that should stay closed to the internet, tried from the server.
const HOME_PORTS = [80, 443, 5001];
const homeScript = (host) => `set -u
ip=$(dig +short +time=4 +tries=2 ${host} A | grep -E '^[0-9.]+$' | head -n 1)
echo "ip $ip"
[ -n "$ip" ] || exit 0
for port in ${HOME_PORTS.join(' ')}; do
  if timeout 4 bash -c "</dev/tcp/$ip/$port" 2>/dev/null; then echo "open $port"; else echo "closed $port"; fi
done
`;
function homePorts(text) {
  const seen = new Map([...text.matchAll(/^(open|closed) (\d+)$/gm)].map((m) => [Number(m[2]), m[1]]));
  if (HOME_PORTS.some((p) => !seen.has(p))) return result('warn', 'nas', 'whether home is closed to the internet: couldn\'t be checked');
  const open = HOME_PORTS.filter((p) => seen.get(p) === 'open');
  if (open.length) return result('warn', 'nas', `home answers the internet on port ${open.join(', ')}, which should be closed`);
  return result('ok', 'nas', `ports ${HOME_PORTS.join(', ')} at home are closed to the internet`);
}

module.exports = { result, cert, siteAnswer, siteNames, domain, zone, hetznerServer, backups, SERVER_SCRIPT, serverFacts, serverInside, HOME_PORTS, homeScript, homePorts };
