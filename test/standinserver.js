'use strict';
// A stand-in server for the tests: an ssh on PATH which runs the server's commands here, with /srv/sites and
// /srv/uploads pointed at temporary folders. (`node --test` also runs this file, which holds no tests.)
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HOSTCTL = path.join(__dirname, '..', 'bin', 'hostctl');
const HELPER = path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-site');
const isRoot = process.platform === 'linux' && process.getuid() === 0;
const DEPLOY = isRoot ? 12345 : process.getuid?.();
const AS_DEPLOY = isRoot ? `setpriv --reuid=${DEPLOY} --regid=${DEPLOY} --clear-groups --` : '';
const skip = process.platform !== 'linux' && 'the stand-in server needs GNU tools';

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-deploy-'));
  fs.chmodSync(root, 0o755);
  const [srv, up, stage, caddy, bin, build] = ['srv', 'up', 'stage', 'caddy', 'bin', 'build'].map((d) => { fs.mkdirSync(path.join(root, d)); return path.join(root, d); });
  fs.chownSync(up, DEPLOY, DEPLOY);
  fs.writeFileSync(path.join(bin, 'sitekeeper-site'), fs.readFileSync(HELPER, 'utf8')
    .replace(/^SITES=.*$/m, `SITES=${srv}`).replace(/^UPLOADS=.*$/m, `UPLOADS=${up}`).replace(/^STAGE=.*$/m, `STAGE=${stage}`)
    .replace(/^CADDY=.*$/m, `CADDY=${caddy}`).replace(/^OWNER=.*$/m, `OWNER=${DEPLOY}`).replace('-user root', `-user ${process.getuid()}`), { mode: 0o755 });
  // BEFORE: what someone else with deploy's key does just before a command that contains BEFORE_CMD.
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/bash
cmd="\${@: -1}"
[ "$1" = -V ] && exit 0
# A server that starts out new (NEW, for setup.test.js): deploy gets in only once root has run bootstrap,
# and the first run of that stops halfway.
if [ -n "$NEW" ]; then
  case "$*" in
    *" root@"*) read -r -s -p "New password: " a; echo; read -r -s -p "Retype new password: " b; echo
      [ -n "$a" ] && [ "$a" = "$b" ] || exit 1
      if [ ! -e "$NEW" ]; then touch "$NEW"; echo "bootstrap: stopped halfway" >&2; exit 1; fi
      mkdir -p "$NEW.sshd"; touch "$NEW.sshd/01-sitekeeper.conf"; exit 0;;
  esac
  [ -e "$NEW" ] || { echo "deploy@server: Permission denied (publickey)." >&2; exit 255; }
fi
[ "$cmd" = "bash -s" ] && cmd=$(cat)
if [ -n "$FAIL" ] && [[ "$cmd" == *"$FAIL"* ]]; then echo "stand-in failure" >&2; exit 1; fi
if [ -n "$BEFORE" ] && [[ "$cmd" == *"$BEFORE_CMD"* ]]; then ${AS_DEPLOY} bash -c "$BEFORE"; fi
cmd=\${cmd//\\/srv\\/sites/${srv}}; cmd=\${cmd//\\/srv\\/uploads/${up}}; cmd=\${cmd//\\/usr\\/local\\/sbin/${bin}}; cmd=\${cmd//\\/etc\\/caddy\\/sites/${caddy}}
cmd=\${cmd//\\/etc\\/ssh\\/sshd_config.d/$NEW.sshd}
if [[ "$cmd" == "sudo -n "* ]]; then exec bash -c "\${cmd#sudo -n }"; fi
exec ${AS_DEPLOY} bash -c "$cmd"
`, { mode: 0o755 });
  const site = path.join(srv, 'example.com');
  return {
    root, bin, site, build, up, stage, caddy,
    write: (name, text, mode = 0o644) => { fs.mkdirSync(path.dirname(path.join(build, name)), { recursive: true }); fs.writeFileSync(path.join(build, name), text); fs.chmodSync(path.join(build, name), mode); },
    run: (args, env = {}) => spawnSync(process.execPath, [HOSTCTL, ...args], { encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: root, SITEKEEPER_ROOT: path.join(__dirname, '..', 'examples'), PATH: `${bin}:${process.env.PATH}`, ...env } }),
    releases: () => fs.readdirSync(path.join(site, 'releases')).filter((n) => !n.includes('.manifest')).sort(),
    live: () => fs.readFileSync(path.join(site, 'current', 'index.html'), 'utf8'),
    // Release names count seconds: make the ones there older rather than wait.
    age() {
      const cur = path.basename(fs.readlinkSync(path.join(site, 'current')));
      const older = (n) => n.replace(/^(\d{4})/, (y) => Number(y) - 1);
      for (const n of fs.readdirSync(path.join(site, 'releases')).sort()) fs.renameSync(path.join(site, 'releases', n), path.join(site, 'releases', older(n)));
      fs.unlinkSync(path.join(site, 'current'));
      fs.symlinkSync(`releases/${older(cur)}`, path.join(site, 'current'));
    },
    done: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
module.exports = { setup, skip, isRoot, DEPLOY, AS_DEPLOY, HOSTCTL, HELPER };
