'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { sshBinary, keyArgs, explain, options, EXAMPLE_IPV4 } = require('../lib/ssh');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ssh-'));

test('deploy\'s own key is used, and only it, once it exists', () => {
  const home = tmp();
  assert.deepStrictEqual(keyArgs(home), []);
  fs.mkdirSync(path.join(home, '.ssh'));
  fs.writeFileSync(path.join(home, '.ssh', 'sitekeeper_deploy'), '');
  const args = keyArgs(home);
  assert.deepStrictEqual([args[0], ...args.slice(2)], ['-i', '-o', 'IdentitiesOnly=yes']);
  assert.match(args[1], /\/\.ssh\/sitekeeper_deploy$/);
});

test('Windows uses its own ssh.exe, others the ssh on the path', () => {
  assert.strictEqual(sshBinary({ platform: 'linux' }), 'ssh');
  const root = tmp();
  assert.strictEqual(sshBinary({ platform: 'win32', root }), 'ssh');
  const exe = path.join(root, 'System32', 'OpenSSH', 'ssh.exe');
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  fs.writeFileSync(exe, '');
  assert.strictEqual(sshBinary({ platform: 'win32', root }), exe);
});

test('a refused key comes with advice; other errors are left alone', () => {
  assert.match(explain('deploy@x: Permission denied (publickey).'), /ssh-add ~\/\.ssh\/sitekeeper_deploy/);
  assert.strictEqual(explain(' other \n'), 'other');
  assert.strictEqual(explain(undefined), '');
  assert.match(explain(`ssh: connect to host ${EXAMPLE_IPV4} port 22: Connection timed out`), /hostctl setup/);
  assert.match(explain('No ED25519 host key is known for 198.51.100.7 and you have requested strict checking.\nHost key verification failed.'), /hostctl server trust/);
});

test('ssh never asks questions and trusts only the pinned host keys', () => {
  for (const o of ['BatchMode=yes', 'StrictHostKeyChecking=yes']) assert.ok(options().includes(o), o);
  assert.ok(options().some((o) => /^UserKnownHostsFile=".*server\/known_hosts"$/.test(o)));
});
