'use strict';
// nas/install-acme.sh step 3: a new certificate when the names have changed. Run with its folders in a temporary one,
// a stand-in acme.sh that makes a self-signed certificate for the names it is given, and empty DSM tools.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const why = process.platform !== 'linux' ? 'not Linux'
  : process.getuid() !== 0 ? 'needs root'
  : spawnSync('openssl', ['version']).status !== 0 ? 'no openssl'
  : false;

test('install-acme.sh issues a new certificate when the names change, and only then', { skip: why }, () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-acme-'));
  try {
    const [home, conf, bin] = ['home', 'conf', 'bin'].map((n) => { fs.mkdirSync(path.join(d, n)); return path.join(d, n); });
    fs.writeFileSync(path.join(conf, 'account.conf'), "SAVED_HETZNER_TOKEN='x'\n");
    for (const t of ['synouser', 'synogroup', 'synosetkeyvalue']) fs.writeFileSync(path.join(bin, t), '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(path.join(home, 'acme.sh'), `#!/bin/bash
VER=3.1.8
echo "$*" >> "${d}/log"
[[ "$*" == *--issue* ]] || exit 0
[ ! -e "${d}/fails" ] || exit 1
names=(); while [ $# -gt 0 ]; do if [ "$1" = -d ]; then names+=("$2"); shift; fi; shift; done
mkdir -p "${conf}/\${names[0]}_ecc"
san=$(printf ',DNS:%s' "\${names[@]}")
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout /dev/null -subj "/CN=\${names[0]}" -addext "subjectAltName=\${san#,}" -out "${conf}/\${names[0]}_ecc/fullchain.cer" 2>/dev/null
`, { mode: 0o755 });
    const script = path.join(d, 'install.sh');
    fs.writeFileSync(script, fs.readFileSync(path.join(__dirname, '..', 'nas', 'install-acme.sh'), 'utf8')
      .replace(/^HOME_DIR=.*$/m, `HOME_DIR=${home}`).replace(/^CONF_DIR=.*$/m, `CONF_DIR=${conf}`));
    const log = path.join(d, 'log');
    const run = (names) => {
      fs.rmSync(log, { force: true });
      const r = spawnSync('sh', [script, 'my cert', names], { encoding: 'utf8', cwd: d, env: { PATH: `${bin}:${process.env.PATH}` } });
      const asked = fs.readFileSync(log, 'utf8').split('\n');
      return { status: r.status, out: r.stdout + r.stderr, issue: asked.find((l) => l.includes('--issue')), deploy: asked.find((l) => l.includes('--deploy ')) };
    };

    const first = run('*.example.com');
    assert.strictEqual(first.status, 0, first.out);
    assert.match(first.issue, /-d \*\.example\.com$/); // no --force
    const same = run('*.example.com');
    assert.match(same.out, /already issued/);
    assert.strictEqual(same.issue, undefined);
    assert.ok(same.deploy);

    // More names, the same first one. A try that fails puts nothing in DSM, and the next one tries again.
    fs.writeFileSync(path.join(d, 'fails'), '');
    const failed = run('*.example.com example.com');
    assert.notStrictEqual(failed.status, 0);
    assert.strictEqual(failed.deploy, undefined);
    fs.rmSync(path.join(d, 'fails'));
    const more = run('*.example.com example.com');
    assert.strictEqual(more.status, 0, more.out);
    assert.match(more.out, /for other names \(\*\.example\.com\), so a new one is issued/);
    assert.match(more.issue, /-d \*\.example\.com -d example\.com --force$/);
    assert.match(more.deploy, /-d \*\.example\.com -d example\.com$/);
    // The same names in capitals or twice, and then fewer.
    assert.match(run('*.example.com EXAMPLE.com example.com').out, /already issued/);
    assert.match(run('*.example.com').issue, /--force$/);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});
