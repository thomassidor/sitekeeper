'use strict';
// server/sbin/sitekeeper-app login: what it hands to `docker login`, and what it refuses.
// Docker is a stand-in on PATH that records its arguments and stdin; nothing needs root.
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const apps = require('../lib/apps');

const HELPER = path.join(__dirname, '..', 'server', 'sbin', 'sitekeeper-app');
const hasBash = spawnSync('bash', ['-c', 'true']).status === 0;

function login(args, input, dockerExit = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-login-'));
  fs.writeFileSync(path.join(dir, 'docker'), `#!/bin/bash\nprintf '%s\\n' "$*" > "${dir}/args"\ncat > "${dir}/stdin"\necho "$DOCKER_CONFIG" > "${dir}/config"\nexit ${dockerExit}\n`, { mode: 0o755 });
  const r = spawnSync('bash', [HELPER, 'login', ...args], { input, encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` } });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : null);
  const out = { ...r, args: read('args'), stdin: read('stdin'), config: read('config') };
  fs.rmSync(dir, { recursive: true, force: true });
  return out;
}

test('login hands the token to docker login on stdin, and never prints it', { skip: !hasBash && 'no bash' }, () => {
  const r = login(['ghcr.io', 'someone'], 'ghp_Token123\r\nsecond line\n');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.args, 'login ghcr.io --username someone --password-stdin\n');
  assert.strictEqual(r.stdin, 'ghp_Token123');
  assert.strictEqual(r.config, '/root/.docker\n');
  assert.ok(!(r.stdout + r.stderr).includes('ghp_Token123'));
  assert.match(r.stdout, /logged in to ghcr\.io as someone/);
});

test('login refuses odd hosts, users and tokens before Docker is asked', { skip: !hasBash && 'no bash' }, () => {
  const bad = [
    [['ghcr.io', 'someone'], ''],
    [['ghcr.io', 'someone'], 'two words\n'],
    [['ghcr.io', 'someone'], 'tokén\n'],
    [['localhost', 'someone'], 't\n'],
    [['ghcr.io/x', 'someone'], 't\n'],
    [['-h', 'someone'], 't\n'],
    [['ghcr.io', '--password=x'], 't\n'],
    [['ghcr.io', ''], 't\n'],
    [['ghcr.io', 'a', 'b'], 't\n'],
  ];
  for (const [args, input] of bad) {
    const r = login(args, input);
    assert.notStrictEqual(r.status, 0, JSON.stringify(args));
    assert.strictEqual(r.args, null, `docker was called for ${JSON.stringify(args)}`);
  }
});

test('a token the registry refuses is an error that does not show it', { skip: !hasBash && 'no bash' }, () => {
  const r = login(['ghcr.io', 'someone'], 'ghp_Wrong\n', 1);
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /did not accept the token for someone/);
  assert.ok(!(r.stdout + r.stderr).includes('ghp_Wrong'));
});

test('hostctl logs in to app_registry\'s host', () => {
  assert.deepStrictEqual(apps.registryHosts(), ['ghcr.io']);
  assert.deepStrictEqual(apps.registryHosts(['ghcr.io/you', 'ghcr.io/other', 'registry.example.com/you']), ['ghcr.io', 'registry.example.com']);
  assert.ok(apps.REGISTRY_USER.test('some-one'));
  assert.ok(!apps.REGISTRY_USER.test('-x'));
  assert.ok(!apps.REGISTRY_USER.test('a b'));
});
