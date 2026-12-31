'use strict';
// Packs server/ (code and configuration, see pack) into one gzipped tar, small enough to ride inside a single ssh command, so
// `hostctl server bootstrap --run` needs one login (one passphrase, one sudo password) and no scp.
// A plain ustar writer, so nothing depends on which tar the PC has.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const YAML = require('yaml');

// What fits in one ssh command, with room left for the rest of it (paths, options and remoteCommand's own words:
// under 1000). Windows' command line stops at 32767 characters. Linux takes 131072 in one argument, which counts
// on the server too, wherever the command comes from.
const maxB64 = (platform = process.platform) => (platform === 'win32' ? 31500 : 120000);

function listFiles(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

// Scripts are executable; everything else is read-only data. (Windows has no exec bit to copy.)
const modeFor = (name) => (name.startsWith('sbin/') || name.endsWith('.sh') ? 0o755 : 0o644);

function header(name, mode, size, mtime) {
  if (Buffer.byteLength(name) > 100) throw new Error(`server/${name}: name too long for the bundle`);
  const h = Buffer.alloc(512);
  const put = (s, off) => h.write(s, off, 'ascii');
  const oct = (n, len) => n.toString(8).padStart(len - 1, '0') + '\0';
  h.write(name, 0, 'utf8');
  put(oct(mode, 8), 100);
  put(oct(0, 8), 108);
  put(oct(0, 8), 116);
  put(oct(size, 12), 124);
  put(oct(mtime, 12), 136);
  put('        ', 148);
  put('0', 156);
  put('ustar\0', 257);
  put('00', 263);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return h;
}

// bootstrap.sh and the helpers come from the code; everything else in server/ (server.yaml, keys,
// apps/) from the configuration. Usually one folder, but a configuration repo
// keeps its own server/ next to this repo (lib/paths.js).
const isCode = (name) => name === 'bootstrap.sh' || name.startsWith('sbin/');
// known_hosts is for this side's ssh; nothing on the server reads it, and keys hardly compress.
const staysHere = (name) => name === 'known_hosts';

// bootstrap.sh and the helpers in sbin/ travel without their comment lines (the shebang stays) and indentation: the
// command --run sends has room for about 30k characters on Windows, and the comments are a third of them. Only
// whole lines that start with # go, and nothing inside a here-document, which is text for a file on the
// server; a script with a quoted text over several lines keeps its indentation (INDENTED).
// test/bundle.test.js checks with bash's own parser that each script is the same program without them. The
// repo keeps the commented original.
// The authorized_keys files lose their comment lines, which bootstrap.sh skips anyway.
// The YAML files (server.yaml, the apps' app.yaml and compose.yaml) lose their comments too, also the
// ones after a value, but only when the YAML still parses to the same thing (a # inside a block scalar
// or quotes is text), so the server reads exactly the settings the repo has.
const INDENTED = ['sbin/sitekeeper-status'];
function forTransport(name, data) {
  if (/^authorized_keys/.test(name)) return Buffer.from(data.toString('utf8').replace(/^#.*\n/gm, ''), 'utf8');
  if (/\.ya?ml$/.test(name)) {
    const text = data.toString('utf8');
    const same = (bare) => { try { return JSON.stringify(YAML.parse(text)) === JSON.stringify(YAML.parse(bare)); } catch { return false; } };
    const lines = text.split('\n').filter((l) => !/^\s*#/.test(l));
    const bare = [lines.map((l) => l.replace(/[ \t]+#.*$/, '')), lines].map((l) => l.join('\n')).find(same);
    return bare === undefined ? data : Buffer.from(bare, 'utf8');
  }
  if (!isCode(name)) return data;
  let end = null; // the word that ends the here-document we're in
  const out = [];
  data.toString('utf8').split('\n').forEach((l, i) => {
    if (end !== null) {
      if (l === end) end = null;
      out.push(l);
    } else if (i === 0 || !/^\s*#/.test(l)) {
      end = /(?:^|[^<])<<(['"]?)([A-Za-z_]+)\1(?:\s|$)/.exec(l)?.[2] ?? null;
      out.push(INDENTED.includes(name) ? l : l.replace(/^[ \t]+/, ''));
    }
  });
  return Buffer.from(out.join('\n'), 'utf8');
}

// Returns { files: [{ name, mode, size }], tar: Buffer (gzipped) }.
function pack(codeDir, configDir = codeDir, { mtime = Math.floor(Date.now() / 1000) } = {}) {
  const sources = [
    ...listFiles(codeDir).filter(isCode).map((name) => ({ name, file: path.join(codeDir, name) })),
    ...(fs.existsSync(configDir) ? listFiles(configDir) : []).filter((n) => !isCode(n) && !staysHere(n)).map((name) => ({ name, file: path.join(configDir, name) })),
  // The code last, and memLevel 7 below: gzip makes this one some 200 characters smaller than with everything by
  // name and its default, 8. Only the size depends on it.
  ].sort((a, b) => isCode(a.name) - isCode(b.name) || a.name.localeCompare(b.name));
  const files = [];
  const parts = [];
  for (const { name, file } of sources) {
    const data = forTransport(name, fs.readFileSync(file));
    // A CR would break bash and sshd's files on the server (git keeps these LF; see .gitattributes).
    if (data.includes(0x0d)) throw new Error(`server/${name} has Windows line endings (CR); fix them before bootstrapping`);
    const mode = modeFor(name);
    files.push({ name, mode, size: data.length });
    parts.push(header(name, mode, data.length, mtime), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return { files, tar: zlib.gzipSync(Buffer.concat(parts), { level: 9, memLevel: 7 }) };
}

// The one command run as admin: unpack into ~/sitekeeper-server (fresh each time), then bootstrap
// as root. Only base64 characters and plain words, so it survives Windows' argument quoting.
function remoteCommand(tarGz, platform = process.platform) {
  const b64 = tarGz.toString('base64');
  const max = maxB64(platform);
  if (b64.length > max) throw new Error(`server/ packs to ${b64.length} characters, over the ${max} one ssh command can carry${platform === 'win32' ? ' on Windows. Run it from Linux or macOS (WSL too), or by hand' : '. Do it by hand'}: hostctl server bootstrap prints the commands`);
  return [
    'set -e',
    'rm -rf sitekeeper-server',
    'mkdir -m 700 sitekeeper-server',
    `echo ${b64} | base64 -d | tar -xzf - -C sitekeeper-server --no-same-owner`,
    'exec sudo bash sitekeeper-server/bootstrap.sh',
  ].join('; ');
}

module.exports = { pack, remoteCommand, forTransport, maxB64 };
