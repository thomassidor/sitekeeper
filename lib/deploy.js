'use strict';
// Static deploys: only changed files travel, every release is complete on its own, and going
// live is one atomic rename of the `current` symlink.
//
// /srv/sites/<domain>/
//   releases/<UTC timestamp>/                 the files (unchanged ones hardlinked to the previous release)
//   releases/<UTC timestamp>.manifest.json    { path: { size, sha256 } }, kept outside the web root
//   current -> releases/<UTC timestamp>

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const ssh = require('./ssh');
const { SRV } = require('./sites');

const KEEP = 3;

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
d=${SRV}/${domain}
if [ -L "$d/current" ] && [ -f "$d/$(readlink "$d/current").manifest.json" ]; then
  echo "release $(basename "$(readlink "$d/current")")"; cat "$d/$(readlink "$d/current").manifest.json"
else echo "release none"; echo '{}'; fi
`);
  const [first, ...rest] = out.split('\n');
  return { release: first.replace(/^release /, ''), files: JSON.parse(rest.join('\n')) };
}

async function deploy(domain, dir, { log = console.log } = {}) {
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
  const rel = `${SRV}/${domain}/releases/${release}`;
  // 1. A new release: a hardlinked copy of the live one, minus removed files (names on stdin).
  ssh.runWithInput(`set -eu; mkdir -p ${SRV}/${domain}/releases; cd ${SRV}/${domain}; if [ -e releases/${release} ]; then echo 'release ${release} exists already' >&2; exit 1; fi; if [ -L current ]; then cp -al "$(readlink current)" releases/${release}; else mkdir releases/${release}; fi; cd releases/${release}; while IFS= read -r f; do if [ -n "$f" ]; then rm -f -- "$f"; fi; done; find . -mindepth 1 -type d -empty -delete`, c.remove.join('\n') + '\n');
  try {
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
    // The manifest goes last: a release without one is an upload that never finished.
    ssh.runWithInput(`cat > ${rel}.manifest.json.new && mv ${rel}.manifest.json.new ${rel}.manifest.json`, JSON.stringify(next));
  } catch (e) {
    // Nothing points at it. If this fails too (no connection), the next deploy's prune removes it.
    try { ssh.run(`rm -rf -- ${rel} ${rel}.manifest.json.new ${rel}.manifest.json\n`); } catch { /* the first error says why */ }
    throw e;
  }
  ssh.run(switchScript(domain, release));
  log(`  Live: release ${release}`);
  const pruned = prune(domain);
  if (pruned.length) log(`  Removed old releases: ${pruned.join(', ')}`);
  return { release, changed: true };
}

// Atomic switch: a new symlink renamed over the old one.
function switchScript(domain, release) {
  return `set -eu
cd ${SRV}/${domain}
[ -d releases/${release} ] || { echo "no release ${release}" >&2; exit 1; }
ln -sfn releases/${release} current.new
mv -T current.new current
`;
}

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

// Older releases are removed without asking.
function prune(domain) {
  const drop = toPrune(releases(domain));
  if (drop.length) {
    ssh.run(`set -eu
cd ${SRV}/${domain}/releases
${drop.map((n) => `rm -rf -- ${shq(n)} ${shq(`${n}.manifest.json`)}`).join('\n')}
`);
  }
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
  ssh.run(switchScript(domain, target));
  return { from: current, to: target };
}

module.exports = { deploy, rollback, releases, changes, toPrune };
