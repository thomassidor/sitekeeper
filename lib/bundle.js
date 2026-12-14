'use strict';
// Packs server/ (code and configuration, see pack) into one gzipped tar, small enough to ride inside a single ssh command, so
// `hostctl server bootstrap --run` needs one login (one passphrase, one sudo password) and no scp.
// A plain ustar writer, so nothing depends on which tar the PC has.

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

// Windows' command line stops at 32767 characters; leave room for the rest of the ssh command.
const MAX_B64 = 30000;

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
// pinned host keys, apps/) from the configuration. Usually one folder, but a configuration repo
// keeps its own server/ next to this repo (lib/paths.js).
const isCode = (name) => name === 'bootstrap.sh' || name.startsWith('sbin/');

// Returns { files: [{ name, mode, size }], tar: Buffer (gzipped) }.
function pack(codeDir, configDir = codeDir, { mtime = Math.floor(Date.now() / 1000) } = {}) {
  const sources = [
    ...listFiles(codeDir).filter(isCode).map((name) => ({ name, file: path.join(codeDir, name) })),
    ...(fs.existsSync(configDir) ? listFiles(configDir) : []).filter((n) => !isCode(n)).map((name) => ({ name, file: path.join(configDir, name) })),
  ].sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  const parts = [];
  for (const { name, file } of sources) {
    const data = fs.readFileSync(file);
    // A CR would break bash and sshd's files on the server (git keeps these LF; see .gitattributes).
    if (data.includes(0x0d)) throw new Error(`server/${name} has Windows line endings (CR); fix them before bootstrapping`);
    const mode = modeFor(name);
    files.push({ name, mode, size: data.length });
    parts.push(header(name, mode, data.length, mtime), data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  parts.push(Buffer.alloc(1024));
  return { files, tar: zlib.gzipSync(Buffer.concat(parts), { level: 9 }) };
}

// The one command run as admin: unpack into ~/sitekeeper-server (fresh each time), then bootstrap
// as root. Only base64 characters and plain words, so it survives Windows' argument quoting.
function remoteCommand(tarGz) {
  const b64 = tarGz.toString('base64');
  if (b64.length > MAX_B64) throw new Error(`server/ packs to ${b64.length} characters, over the ${MAX_B64} one ssh command can carry`);
  return [
    'set -e',
    'rm -rf sitekeeper-server',
    'mkdir -m 700 sitekeeper-server',
    `echo ${b64} | base64 -d | tar -xzf - -C sitekeeper-server --no-same-owner`,
    'exec sudo bash sitekeeper-server/bootstrap.sh',
  ].join('; ');
}

module.exports = { pack, remoteCommand, MAX_B64 };
