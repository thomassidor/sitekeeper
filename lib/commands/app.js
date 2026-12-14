'use strict';
// hostctl app deploy|rollback|status|logs|backup|secret|check   (server/apps/<app>, see lib/apps.js)
// Every server step goes through sudo sitekeeper-app, the one Docker door deploy has.

const apps = require('../apps');
const ssh = require('../ssh');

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

async function app(args, opts) {
  const [sub, name, extra] = args;
  const usage = 'usage: hostctl app deploy <app> --tag <tag> | rollback <app> | status <app> | logs <app> | backup <app> | secret <app> <KEY> (value on stdin) | check';
  if (sub === 'check') {
    for (const n of apps.listApps()) {
      const a = apps.loadApp(n);
      console.log(`${n}: compose.yaml has the allowed shape (127.0.0.1:${a.port})`);
    }
    return;
  }
  if (!sub || !name) throw new Error(usage);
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
    case 'secret': {
      if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(extra || '')) throw new Error('hostctl app secret <app> <KEY>, with the value on stdin (it is never printed)');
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
