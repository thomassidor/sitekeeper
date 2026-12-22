'use strict';
// hostctl check on a copy of the example configuration with something added that can't work.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO = path.join(__dirname, '..');

// change(write, read) edits the copy; paths are relative to it.
function check(change) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-check-'));
  try {
    fs.cpSync(path.join(REPO, 'examples'), root, { recursive: true });
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');
    change((f, text) => { fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); fs.writeFileSync(path.join(root, f), text); }, read);
    return spawnSync(process.execPath, [path.join(REPO, 'bin', 'hostctl'), 'check'], { encoding: 'utf8', env: { ...process.env, SITEKEEPER_ROOT: root } });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const refused = (change, why) => { const r = check(change); assert.strictEqual(r.status, 1, r.stdout); assert.match(r.stderr, why); };

test('two apps with the same uid, or the same port, are refused', () => {
  const second = (from, to) => (write, read) => {
    const [app, compose] = ['app.yaml', 'compose.yaml'].map((f) => read(`server/apps/tallykeeper/${f}`).replaceAll('tallykeeper', 'other').replaceAll(from, to));
    write('server/apps/other/app.yaml', app);
    write('server/apps/other/compose.yaml', compose);
  };
  refused(second('4380', '4381'), /both use uid 10380/); // 10380 has no 4380 in it
  refused(second('10380', '10381'), /both use port 4380/);
});

test('two sites with the same name are refused, unless one is live and the other a preview', () => {
  const other = (live, alias) => (write, read) => {
    write('sites/example.com/site.yaml', read('sites/example.com/site.yaml').replace(/^live: .*$/m, 'live: true'));
    write('sites/other.example/site.yaml', `domain: other.example\ntype: static\nlive: ${live}\naliases: [${alias}]\n`);
  };
  refused(other(true, 'www.example.com'), /both have the name www\.example\.com/);
  refused(other(true, 'example.com'), /both have the name example\.com/);
  assert.strictEqual(check(other(false, 'www.example.com')).status, 0);
  assert.strictEqual(check(other(true, 'www.other.example')).status, 0);
});

test('a CNAME next to another record is refused', () => {
  refused((write, read) => write('dns/example.com.yaml', `${read('dns/example.com.yaml').trimEnd()}\n  - name: both\n    type: CNAME\n    values: ["example.com."]\n  - name: both\n    type: A\n    values: ["203.0.113.10"]\n`), /both has a CNAME and A records/);
});
