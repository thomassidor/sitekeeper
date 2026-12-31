'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { byHand, changesFor, current, describe, loadServer } = require('../lib/commands/server');
const { bootstrapFunction } = require('./bootstrapfunction');

const ANY = ['0.0.0.0/0', '::/0'];
const rule = (protocol, port) => ({ direction: 'in', protocol, ...(port ? { port } : {}), source_ips: ANY, description: null });
const want = { id: 1, backups: true, firewall: { name: 'fw', rules: [rule('tcp', '22'), rule('icmp')] } };

test('nas_closed_ports is a list of ports', () => {
  const read = (line) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-ports-'));
    fs.mkdirSync(path.join(root, 'server'));
    fs.writeFileSync(path.join(root, 'server', 'server.yaml'), `name: x\nid: 1\nproject: sites\nipv4: 192.0.2.1\n${line}\n`);
    const r = spawnSync(process.execPath, ['-e', "console.log(JSON.stringify(require('./lib/commands/server').loadServer().nas_closed_ports))"], { cwd: path.join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, SITEKEEPER_ROOT: root } });
    return r.status === 0 ? r.stdout.trim() : r.stderr;
  };
  assert.strictEqual(read('nas_closed_ports: [80, 5001]'), '[80,5001]');
  assert.strictEqual(read('nas_closed_ports: []'), '[]');
  for (const odd of ['80', '[http]', '[0]', '["80; reboot"]']) assert.match(read(`nas_closed_ports: ${odd}`), /must be a list of ports/, odd);
});

test('missing backups and firewall are planned', () => {
  const ops = changesFor(want, { server: { backup_window: null }, firewall: null }).map((c) => c.op);
  assert.deepStrictEqual(ops, ['enable_backup', 'create_firewall']);
});

test('in sync when rules match in another order and with other descriptions', () => {
  const firewall = { rules: [{ ...rule('icmp'), description: 'ping' }, { ...rule('tcp', '22'), source_ips: ['::/0', '0.0.0.0/0'] }], applied_to: [{ type: 'server', server: { id: 1 } }] };
  assert.deepStrictEqual(changesFor(want, { server: { backup_window: '22-02' }, firewall }), []);
});

test('changed rules and a detached firewall are planned', () => {
  const firewall = { rules: [rule('tcp', '22')], applied_to: [] };
  const ops = changesFor(want, { server: { backup_window: '22-02' }, firewall }).map((c) => c.op);
  assert.deepStrictEqual(ops, ['set_rules', 'apply_firewall']);
});

test('any other firewall on the server is named, and is not a change for apply', async (t) => {
  const own = { id: 7, name: 'fw', rules: want.firewall.rules, applied_to: [{ type: 'server', server: { id: 1 } }] };
  const other = { id: 8, name: 'old-one', rules: [rule('tcp', '8080')], applied_to: [{ type: 'label_selector', label_selector: { selector: 'a=b' } }] };
  const api = {
    '/servers/1': { server: { id: 1, backup_window: '22-02', public_net: { ipv4: { ip: '192.0.2.1' }, firewalls: [{ id: 7, status: 'applied' }, { id: 8, status: 'applied' }] } } },
    '/firewalls?name=fw': { firewalls: [own] },
    '/firewalls/8': { firewall: other },
  };
  t.mock.method(globalThis, 'fetch', async (url) => {
    const found = api[url.replace('https://api.hetzner.cloud/v1', '')];
    return new Response(JSON.stringify(found || { error: { message: url } }), { status: found ? 200 : 404 });
  });
  process.env.HETZNER_TOKEN_MADEUP = 'x';
  t.after(() => { delete process.env.HETZNER_TOKEN_MADEUP; });
  const mine = { ...want, project: 'madeup', ipv4: '192.0.2.1' };
  const changes = changesFor(mine, await current(mine));
  assert.deepStrictEqual(changes, [{ op: 'other_firewall', firewall: other }]);
  assert.strictEqual(byHand(changes[0]), true);
  assert.match(describe(changes[0], mine), /"old-one" \(tcp 8080 in\)/);
});

test('protection is planned unless delete and rebuild both match, and left alone when not set', () => {
  const ops = (protection, actual) => changesFor({ id: 1, protection }, { server: { protection: actual }, firewall: null }).map((c) => c.op);
  const off = { delete: false, rebuild: false };
  const on = { delete: true, rebuild: true };
  assert.deepStrictEqual(ops(true, off), ['protect']);
  assert.deepStrictEqual(ops(true, undefined), ['protect']);
  assert.deepStrictEqual(ops(true, { delete: true, rebuild: false }), ['protect']);
  assert.deepStrictEqual(ops(true, on), []);
  assert.deepStrictEqual(ops(false, on), ['unprotect']);
  assert.deepStrictEqual(ops(false, off), []);
  assert.deepStrictEqual(ops(undefined, off), []);
  assert.deepStrictEqual(ops(undefined, on), []);
});

test('a different name at Hetzner is planned as a rename', () => {
  const change = (name) => changesFor({ id: 1, name: 'new-name' }, { server: { name }, firewall: null });
  assert.deepStrictEqual(change('old-name'), [{ op: 'rename', from: 'old-name' }]);
  assert.deepStrictEqual(change('new-name'), []);
});

test('server.yaml loads, and bootstrap.sh reads the same name from it', () => {
  const yaml = fs.readFileSync(path.join(__dirname, '..', 'server', 'server.yaml'), 'utf8');
  // The sed expression in bootstrap.sh, as a regex.
  const names = [...yaml.matchAll(/^name: *([a-z0-9-]*).*$/gm)].map((m) => m[1]);
  assert.deepStrictEqual(names, [loadServer().name]);
});

test('hostctl check passes on the example configuration', () => {
  const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'hostctl'), 'check'], { encoding: 'utf8', env: { ...process.env, SITEKEEPER_ROOT: path.join(__dirname, '..', 'examples') } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 zone\(s\), 3 site\(s\).*1 app\(s\): fine/);
});

test("bootstrap.sh makes cloud-init's hotplug rule skip Docker's devices, once, and leaves a rule it doesn't know alone", { skip: process.platform === 'win32' && 'needs bash and GNU sed' }, () => {
  const fn = bootstrapFunction('hotplug_skip_docker');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-hotplug-'));
  // the rule as cloud-init 26.2 writes it on a Hetzner server
  const rule = '# Installed by cloud-init due to network hotplug userdata\nACTION!="add", GOTO="cloudinit_end"\n\nSUBSYSTEM=="net", ATTR{address}=="86:*", GOTO="cloudinit_hook"\nGOTO="cloudinit_end"\n\nLABEL="cloudinit_hook"\nSUBSYSTEM=="net", RUN+="/usr/lib/cloud-init/hook-hotplug"\nLABEL="cloudinit_end"\n';
  const f = path.join(d, 'rule');
  const run = (file) => spawnSync('bash', ['-c', `set -euo pipefail\n${fn}hotplug_skip_docker "$1"`, 'x', file], { encoding: 'utf8' });
  fs.writeFileSync(f, rule);
  assert.strictEqual(run(f).status, 0);
  const once = fs.readFileSync(f, 'utf8');
  const lines = once.split('\n');
  const at = lines.indexOf('ACTION!="add", GOTO="cloudinit_end"');
  assert.match(lines[at + 1], /^# sitekeeper:/);
  assert.strictEqual(lines[at + 2], 'SUBSYSTEM=="net", KERNEL=="veth*|br-*|docker*", GOTO="cloudinit_end"');
  assert.ok(lines.indexOf('SUBSYSTEM=="net", ATTR{address}=="86:*", GOTO="cloudinit_hook"') > at + 2, 'before the 86: test');
  assert.strictEqual(run(f).status, 0);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), once, 'a second run changes nothing');
  const other = path.join(d, 'other');
  fs.writeFileSync(other, 'SUBSYSTEM=="net", RUN+="/bin/true"\n');
  const r = run(other);
  assert.strictEqual(r.status, 0);
  assert.match(r.stderr, /left as it is/);
  assert.strictEqual(fs.readFileSync(other, 'utf8'), 'SUBSYSTEM=="net", RUN+="/bin/true"\n');
  assert.strictEqual(run(path.join(d, 'none')).status, 0, 'no rule at all is fine');
});

test("bootstrap.sh has cloud-init wait for netplan's rename, and clears old failures only when it installs that", { skip: process.platform === 'win32' && 'needs bash' }, () => {
  const fn = bootstrapFunction('cloud_init_after_rename');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-rename-'));
  const calls = path.join(d, 'calls');
  // a stand-in systemctl: cloud-init-main and -network have failed, the others haven't
  const systemctl = `systemctl() { echo "$*" >> "${calls}"; case "$*" in "is-failed"*main*|"is-failed"*network*) return 0;; "is-failed"*) return 1;; esac; }`;
  const run = () => {
    fs.writeFileSync(calls, '');
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${systemctl}\n${fn}cloud_init_after_rename "$1"`, 'x', d], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0, r.stderr);
    return fs.readFileSync(calls, 'utf8').split('\n').filter((l) => l && !l.startsWith('is-failed'));
  };
  assert.deepStrictEqual(run(), ['daemon-reload', 'reset-failed cloud-init-main.service', 'reset-failed cloud-init-network.service']);
  const dir = path.join(d, 'cloud-init-local.service.d');
  const conf = fs.readFileSync(path.join(dir, '10-sitekeeper.conf'), 'utf8');
  assert.match(conf, /^\[Unit\]\nAfter=netplan-configure\.service$/m);
  assert.match(conf, /^\[Service\]\nExecStartPre=-\/usr\/bin\/udevadm settle --timeout=10$/m);
  assert.deepStrictEqual(run(), [], 'a second run changes nothing and leaves later failures to be seen');
  assert.deepStrictEqual(fs.readdirSync(dir), ['10-sitekeeper.conf']);
});
