'use strict';
// hostctl app deploy|rollback|status|logs|backup|restore|remove|secret|login|check   (server/apps/<app>, see lib/apps.js)
// Every server step goes through sudo sitekeeper-app, the one Docker door deploy has.

const fs = require('node:fs');
const path = require('node:path');
const apps = require('../apps');
const ssh = require('../ssh');
const { APPS_DIR } = require('../paths');
const { SECRET } = require('../settings');

// A nightly or manual backup's file name, as sitekeeper-app backup makes it.
const BACKUP = /^[A-Za-z0-9_.-]+-[0-9]{8}T[0-9]{6}Z\.db$/;

const helper = (...a) => `sudo -n /usr/local/sbin/sitekeeper-app ${a.join(' ')}`;

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (d) => { data += d; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

// Takes an app off the server that is no longer in server/apps: shows what goes and what stays, and does it
// with --yes. Its data and backups stay unless --delete-data is given (ask the owner first).
function remove(name, opts) {
  if (!apps.NAME.test(name)) throw new Error(`not an app name: ${name}`);
  if (fs.existsSync(path.join(APPS_DIR, name))) throw new Error(`${name} is still in the configuration: take server/apps/${name} out, and any site that uses it, run bootstrap, then remove it`);
  const what = [name, ...(opts['delete-data'] ? ['delete-data'] : [])];
  process.stdout.write(ssh.run(helper('remove-plan', ...what) + '\n'));
  if (!opts.yes) return console.log('\nDry run. Re-run with --yes to do it.');
  process.stdout.write('\n' + ssh.run(helper('remove', ...what) + '\n'));
}

async function app(args, opts) {
  const [sub, name, extra] = args;
  const usage = 'usage: hostctl app deploy <app> --tag <tag> | rollback <app> | status <app> | logs <app> | backup <app> | restore <app> --file <database> | restore <app> --backup <name> | remove <app> [--delete-data] [--yes] | secret <app> <KEY> (value on stdin) | login <user> (token on stdin) | check';
  if (sub === 'check') {
    for (const n of apps.listApps()) {
      const a = apps.loadApp(n);
      console.log(`${n}: compose.yaml has the allowed shape (127.0.0.1:${a.port})`);
    }
    return;
  }
  if (!sub || !name) throw new Error(usage);
  if (sub === 'login') {
    // The server's Docker logs in to app_registry's host, so the apps' images can be private.
    const host = apps.registryHost();
    if (!host) throw new Error('set app_registry in server/server.yaml first (e.g. ghcr.io/you)');
    if (!apps.REGISTRY_USER.test(name)) throw new Error('hostctl app login <user>, with a token that can only read packages on stdin (it is never printed)');
    if (process.stdin.isTTY) console.error(`Paste the token for ${name} at ${host} and press Enter, then Ctrl-D (Ctrl-Z, Enter on Windows):`);
    const token = (await readStdin()).split(/\r?\n/)[0];
    if (!token) throw new Error('no token on stdin');
    process.stdout.write(ssh.runWithInput(helper('login', host, name), token + '\n'));
    return;
  }
  if (sub === 'remove') return remove(name, opts);
  apps.loadApp(name); // only apps the repo knows, in the allowed shape
  switch (sub) {
    case 'deploy': {
      const tag = String(opts.tag || '');
      if (!apps.TAG.test(tag)) throw new Error('hostctl app deploy <app> --tag <image tag, e.g. 0.1.0>');
      process.stdout.write(ssh.run(helper('deploy', name, tag) + '\n'));
      return;
    }
    case 'rollback':
    case 'status':
    case 'logs':
    case 'backup':
      process.stdout.write(ssh.run(helper(sub, name) + '\n'));
      return;
    case 'restore': {
      // The app's database replaced by a local SQLite file, streamed to sitekeeper-app restore, or by
      // one of the app's own backups on the server (--backup, nothing leaves the server). The helper
      // checks it, stops the app, moves the old database aside into backups/ and starts it again.
      const a = apps.loadApp(name);
      if (!a.sqlite) throw new Error(`${name} has no sqlite: database in app.yaml`);
      if (typeof opts.backup === 'string') {
        if (!BACKUP.test(opts.backup)) throw new Error(`not a backup name: ${opts.backup} (hostctl app status ${name} lists them)`);
        console.error(`Restoring ${name} from its backup ${opts.backup}; ${name} is stopped while it's put in place.`);
        process.stdout.write(ssh.run(helper('restore', name, opts.backup) + '\n'));
        return;
      }
      const file = opts.file;
      if (typeof file !== 'string') throw new Error('hostctl app restore <app> --file <SQLite database> | --backup <name from hostctl app status>');
      const st = fs.statSync(file);
      if (!st.isFile() || st.size === 0) throw new Error(`${file}: not a database file`);
      const head = Buffer.alloc(16);
      const fd = fs.openSync(file, 'r');
      try { fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
      if (head.toString('latin1') !== 'SQLite format 3\0') throw new Error(`${file}: not a SQLite database`);
      for (const side of ['-wal', '-journal']) {
        if (fs.existsSync(file + side) && fs.statSync(file + side).size > 0) throw new Error(`${file}${side} exists: checkpoint the database first (only the one file is sent)`);
      }
      console.error(`Sending ${file} (${(st.size / 1048576).toFixed(1)} MB) to ${name} as ${a.sqlite}; ${name} is stopped while it's put in place.`);
      process.stdout.write(await ssh.pipeFile(file, helper('restore', name)));
      return;
    }
    case 'secret': {
      if (!SECRET.test(extra || '')) throw new Error('hostctl app secret <app> <KEY>, with the value on stdin (it is never printed)');
      // The server checks it too, against the app.yaml the last bootstrap run put there.
      if (!apps.loadApp(name).secrets.includes(extra)) throw new Error(`${extra} is not a secret ${name} allows: add it to secrets: in server/apps/${name}/app.yaml and have the owner run bootstrap, then set it`);
      if (process.stdin.isTTY) console.error(`Paste the value for ${extra} and press Enter, then Ctrl-D (Ctrl-Z, Enter on Windows):`);
      const value = (await readStdin()).split(/\r?\n/)[0];
      if (!value) throw new Error('no value on stdin');
      process.stdout.write(ssh.runWithInput(helper('secret', name, extra), value + '\n'));
      return;
    }
    default: throw new Error(usage);
  }
}

module.exports = app;
