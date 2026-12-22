'use strict';
// The example configuration (examples/: zones, sites, server.yaml, an app), not whatever is in this repo's own.
process.env.SITEKEEPER_ROOT = require('node:path').join(__dirname, '..', 'examples');
const test = require('node:test');
const assert = require('node:assert');
const { loadApp, checkCompose, listApps } = require('../lib/apps');

const app = { name: 'demo', port: 4390, uid: 10390 };
const good = () => ({
  services: {
    demo: {
      image: 'ghcr.io/thomassidor/demo:${TAG:?set by sitekeeper-app}',
      restart: 'unless-stopped',
      user: '10390:10390',
      ports: ['127.0.0.1:4390:4322'],
      env_file: ['secrets.env'],
      environment: { A: 'b,c' },
      volumes: ['/srv/apps/demo/data:/data'],
      read_only: true,
      tmpfs: ['/tmp'],
      cap_drop: ['ALL'],
      security_opt: ['no-new-privileges:true'],
      pids_limit: 256,
      mem_limit: '512m',
    },
  },
});

test('every app in the repo has the allowed shape', () => {
  assert.ok(listApps().includes('tallykeeper'));
  for (const n of listApps()) assert.ok(loadApp(n).port >= 4300);
  assert.strictEqual(checkCompose(good(), app), true);
});

test('app secret refuses a name app.yaml does not list, before it asks for the value or the server', async () => {
  assert.deepStrictEqual(loadApp('tallykeeper').secrets, ['TK_ADMIN_PASSWORD_HASH']);
  await assert.rejects(require('../lib/commands/app')(['secret', 'tallykeeper', 'NODE_OPTIONS'], {}), /NODE_OPTIONS is not a secret tallykeeper allows: .*run bootstrap/);
});

test('command: a list of plain words, run instead of the image\'s own', () => {
  const d = good();
  d.services.demo.command = ['node', 'bin/demo.mjs', '--base', '/demo'];
  assert.strictEqual(checkCompose(d, app), true);
  for (const c of ['node bin/demo.mjs', [], [1], ['a', '${TAG}'], ['`id`'], ['a\nb'], [['a']], {}, null]) {
    d.services.demo.command = c;
    assert.throws(() => checkCompose(d, app), /command must be a list/, JSON.stringify(c));
  }
});

test('compose files that would give a container the host are refused', () => {
  const bad = [
    [(d) => { d.services.demo.privileged = true; }, /privileged/],
    [(d) => { d.services.demo.cap_add = ['SYS_ADMIN']; }, /cap_add/],
    [(d) => { d.services.demo.network_mode = 'host'; }, /network_mode/],
    [(d) => { d.services.demo.pid = 'host'; }, /pid/],
    [(d) => { d.services.demo.devices = ['/dev/sda']; }, /devices/],
    [(d) => { d.services.demo.volumes = ['/var/run/docker.sock:/sock']; }, /volumes/],
    [(d) => { d.services.demo.volumes = ['/:/host']; }, /volumes/],
    [(d) => { d.services.demo.volumes = ['/srv/apps/demo/data/../../..:/x']; }, /volumes/],
    [(d) => { d.services.demo.volumes = [{ type: 'bind', source: '/', target: '/x' }]; }, /volumes/],
    [(d) => { d.services.demo.ports = ['4390:4322']; }, /ports/],
    [(d) => { d.services.demo.ports = ['0.0.0.0:4390:4322']; }, /ports/],
    [(d) => { d.services.demo.ports = ['127.0.0.1:4391:4322']; }, /ports/],
    [(d) => { d.services.demo.image = 'docker.io/evil/x:1'; }, /image/],
    [(d) => { d.services.demo.image = 'ghcr.io/thomassidor/demo:latest'; }, /image/],
    [(d) => { d.services.demo.read_only = false; }, /read_only/],
    [(d) => { d.services.demo.cap_drop = []; }, /cap_drop/],
    [(d) => { d.services.demo.security_opt = ['seccomp:unconfined']; }, /security_opt/],
    [(d) => { d.services.demo.user = '0'; }, /user/],
    [(d) => { delete d.services.demo.user; }, /user/],
    [(d) => { d.services.demo.user = '1000:1000'; }, /user/],
    [(d) => { d.services.demo.env_file = ['/etc/shadow']; }, /env_file/],
    [(d) => { d.services.demo.environment = { A: '${HOME}' }; }, /environment/],
    [(d) => { d.services.demo.build = '.'; }, /build/],
    [(d) => { d.services.other = d.services.demo; }, /exactly one service/],
    [(d) => { d.volumes = { x: {} }; }, /top/],
    [(d) => { delete d.services.demo.pids_limit; }, /pids_limit/],
    [(d) => { d.services.demo.pids_limit = -1; }, /pids_limit/],
    [(d) => { delete d.services.demo.mem_limit; }, /mem_limit/],
    [(d) => { d.services.demo.mem_limit = '0'; }, /mem_limit/],
  ];
  for (const [change, why] of bad) {
    const d = good();
    change(d);
    assert.throws(() => checkCompose(d, app), why, String(change));
  }
});
