'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const { changesFor, loadServer } = require('../lib/commands/server');

const ANY = ['0.0.0.0/0', '::/0'];
const rule = (protocol, port) => ({ direction: 'in', protocol, ...(port ? { port } : {}), source_ips: ANY, description: null });
const want = { id: 1, backups: true, firewall: { name: 'fw', rules: [rule('tcp', '22'), rule('icmp')] } };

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
  const r = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'hostctl'), 'check'], { encoding: 'utf8', env: { ...process.env, SITEKEEPER_ROOT: path.join(__dirname, '..', 'examples') } });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 zone\(s\), 3 site\(s\).*1 app\(s\): fine/);
});

test("bootstrap.sh makes cloud-init's hotplug rule skip Docker's devices, once, and leaves a rule it doesn't know alone", { skip: process.platform === 'win32' && 'needs bash and GNU sed' }, () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'bootstrap.sh'), 'utf8');
  const fn = src.slice(src.indexOf('hotplug_skip_docker() {'), src.indexOf('\n}\n', src.indexOf('hotplug_skip_docker() {')) + 3);
  assert.ok(fn.startsWith('hotplug_skip_docker() {') && fn.endsWith('}\n'), 'the function is in bootstrap.sh');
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
