'use strict';
// Static deploys: only changed files travel, every release is complete on its own, and going
// live is one atomic rename of the `current` symlink.
//
// /srv/uploads/<domain>/<UTC timestamp>/      deploy's: a release while it's put together
// /srv/sites/<domain>/                        root's folders, changed only by sitekeeper-site (server/sbin)
//   releases/<UTC timestamp>/                 the files (unchanged ones hardlinked to the previous release)
//   releases/<UTC timestamp>.manifest.json    { path: { size, sha256 } }, kept outside the web root
//   current -> releases/<UTC timestamp>
//
// deploy builds the release in /srv/uploads; the helper checks it for links and makes it live. So whoever
// holds deploy's key can't have Caddy serve what a symlink points to.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ssh = require('./ssh');
const { SRV } = require('./sites');

const KEEP = 3;
const UPLOADS = '/srv/uploads';
const HELPER = '/usr/local/sbin/sitekeeper-site';
const helper = (...a) => `sudo -n ${HELPER} ${a.join(' ')}`;

// Every file under dir: { 'a/b.html': { size, sha256 } }. Dotfiles are skipped except .well-known, and so
// are symlinks (Caddy must never follow one out of a release); `skipped` collects their names.
function manifest(dir, skipped = []) {
  const out = {};
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name.startsWith('.') && r !== '.well-known' && !r.startsWith('.well-known/')) continue;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) {
        const buf = fs.readFileSync(path.join(dir, r));
        out[r] = { size: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
      } else skipped.push(r);
    }
  };
  walk('');
  return out;
}

// What a new release needs, given the live one.
function changes(next, live) {
  const upload = Object.keys(next).filter((p) => !live[p] || live[p].sha256 !== next[p].sha256).sort();
  const remove = Object.keys(live).filter((p) => !next[p]).sort();
  return { upload, remove, unchanged: Object.keys(next).length - upload.length };
}

const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z').replace(/:/g, '-');
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function liveManifest(domain) {
  const out = ssh.run(`set -eu
[ -x ${HELPER} ] || { echo "the server has no sitekeeper-site yet: it comes with a bootstrap run (hostctl server bootstrap)" >&2; exit 1; }
d=${SRV}/${domain}
if [ -L "$d/current" ] && [ -f "$d/$(readlink "$d/current").manifest.json" ]; then
  echo "release $(basename "$(readlink "$d/current")")"; cat "$d/$(readlink "$d/current").manifest.json"
else echo "release none"; echo '{}'; fi
`);
  const [first, ...rest] = out.split('\n');
  return { release: first.replace(/^release /, ''), files: JSON.parse(rest.join('\n')) };
}

// With dryRun it only reads from the server, and says what a deploy would do.
async function deploy(domain, dir, { log = console.log, dryRun = false } = {}) {
  if (!fs.existsSync(path.join(dir, 'index.html'))) throw new Error(`${dir} has no index.html; build the site first`);
  const skipped = [];
  const next = manifest(dir, skipped);
  if (skipped.length) log(`  warning: not uploaded, since they aren't plain files (symlinks?): ${skipped.join(', ')}`);
  const live = liveManifest(domain);
  const c = changes(next, live.files);
  log(`${domain}: ${Object.keys(next).length} files locally; live release ${live.release}`);
  log(`  ${c.upload.length} to upload, ${c.remove.length} to remove, ${c.unchanged} unchanged`);
  if (!c.upload.length && !c.remove.length && live.release !== 'none') {
    log('  Already live. Nothing to do.');
    return { release: live.release, changed: false };
  }

  const release = stamp();
  if (dryRun) {
    for (const p of c.upload) log(`    ${live.files[p] ? 'change' : 'add   '} ${p} (${next[p].size} bytes)`);
    for (const p of c.remove) log(`    remove ${p}`);
    const drop = pruneAfter(releases(domain), release);
    log(`  Old releases it would delete: ${drop.join(', ') || 'none'}`);
    log('  Dry run: nothing was changed. Run it again without --dry-run to deploy.');
    return { release: live.release, changed: false };
  }
  const rel = `${UPLOADS}/${domain}/${release}`;
  try {
    // 1. A new release: a hardlinked copy of the live one, minus removed files (names on stdin). Uploads a
    // lost connection left behind go after a day (a newer one may be another deploy at work).
    ssh.runWithInput(startScript(domain, release), c.remove.join('\n') + '\n');
    // 2. Changed and new files. --unlink-first so a hardlinked file is replaced, never written through.
    // Caddy runs as its own user, so a file only its owner may read here must not stay that way there.
    if (c.upload.length) {
      await ssh.pipeTar(dir, c.upload, `set -e; umask 022; tar -xf - -C ${rel} --unlink-first --no-same-owner --no-same-permissions; find ${rel} -type f ! -perm -444 -exec chmod a+r {} +`);
    }
    // 3. Every file must match the local one, and nothing else may be there. Then switch and prune.
    const sums = Object.entries(next).map(([p, f]) => `${f.sha256}  ${p}`).join('\n') + '\n';
    try {
      ssh.runWithInput(`cd ${rel} && sha256sum --quiet --strict -c -`, sums);
    } catch (e) {
      throw new Error(`release ${release} does not match the local files, so current is unchanged.\n${e.message}`);
    }
    const there = ssh.run(`cd ${rel} && find . -type f | sed 's|^\\./||'`).split('\n').filter(Boolean);
    const extra = there.filter((p) => !next[p]);
    if (extra.length) throw new Error(`release ${release} has files that aren't in the build (${extra.slice(0, 5).join(', ')}), so current is unchanged`);
    // 4. root checks it for links, moves it into the site's releases and switches current to it.
    ssh.runWithInput(helper('publish', domain, release), JSON.stringify(next));
  } finally {
    // Live or not, the upload is done with. If this fails (no connection), a later deploy removes it.
    try { ssh.run(`rm -rf -- ${rel}\n`); } catch { /* the deploy's own result says what matters */ }
  }
  log(`  Live: release ${release}`);
  const pruned = prune(domain);
  if (pruned.length) log(`  Removed old releases: ${pruned.join(', ')}`);
  return { release, changed: true };
}

// What starts an upload, as one command (its stdin is the list of files to leave out). The copy holds no
// links: a release from before /srv/sites was root's could.
const startScript = (domain, release) => [
  'set -eu; umask 022',
  `mkdir -p ${UPLOADS}/${domain}; cd ${UPLOADS}/${domain}`,
  'find . -mindepth 1 -maxdepth 1 -mmin +1440 -exec rm -rf -- {} +',
  `if [ -e ${release} ] || [ -e ${SRV}/${domain}/releases/${release} ]; then echo 'release ${release} exists already' >&2; exit 1; fi`,
  `if [ -L ${SRV}/${domain}/current ]; then cp -RPl "${SRV}/${domain}/$(readlink ${SRV}/${domain}/current)" ${release}; else mkdir ${release}; fi`,
  `cd ${release}; find . -type l -delete`,
  'while IFS= read -r f; do if [ -n "$f" ]; then rm -f -- "$f"; fi; done',
  'find . -mindepth 1 -type d -empty -delete',
].join('; ');

// `complete`: its manifest is there. One without is a deploy that failed or is still uploading.
function releases(domain) {
  const out = ssh.run(`set -eu
cd ${SRV}/${domain} 2>/dev/null || exit 0
echo "current $(basename "$(readlink current 2>/dev/null || echo none)")"
for r in $(ls -1 releases | grep -v '\\.manifest\\.json' | sort); do if [ -f "releases/$r.manifest.json" ]; then s=complete; else s=partial; fi; echo "release $r $s $(du -sh releases/$r | cut -f1) $(find releases/$r -type f | wc -l)"; done
`);
  const current = out.match(/^current (\S+)/m)?.[1] || 'none';
  const list = [...out.matchAll(/^release (\S+) (complete|partial) (\S+) (\d+)/gm)].map((m) => ({ name: m[1], complete: m[2] === 'complete', size: m[3], files: Number(m[4]), current: m[1] === current }));
  return { current, list };
}

// What prune removes: all but the newest KEEP complete releases and the current one. Uploads that never
// finished don't count as releases to keep; those older than the current release go too (a newer one
// may be another deploy at work).
function toPrune({ current, list }) {
  const complete = list.filter((r) => r.complete).map((r) => r.name);
  const keep = new Set([...complete.slice(-KEEP), current]);
  return list.filter((r) => !keep.has(r.name) && (r.complete || r.name < current)).map((r) => r.name);
}

// What prune will remove once `release` is there and live.
const pruneAfter = ({ list }, release) => toPrune({ current: release, list: [...list, { name: release, complete: true }] });

// Older releases are removed without asking.
function prune(domain) {
  const drop = toPrune(releases(domain));
  if (drop.length) ssh.run(`${helper('prune', domain, ...drop.map(shq))}\n`);
  return drop;
}

// Back to the release before the current one, or to a named one.
function rollback(domain, to) {
  const { current, list } = releases(domain);
  const target = to || (current === 'none' ? null : list.filter((r) => r.complete && r.name < current).pop()?.name);
  if (!target) throw new Error(`${domain}: no release before ${current}`);
  const found = list.find((r) => r.name === target);
  if (!found) throw new Error(`${domain}: no release ${target}`);
  if (!found.complete) throw new Error(`${domain}: release ${target} is an upload that never finished`);
  ssh.run(`${helper('switch', domain, shq(target))}\n`);
  return { from: current, to: target };
}

module.exports = { deploy, rollback, releases, changes, toPrune, UPLOADS, helper };
