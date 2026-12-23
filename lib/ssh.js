'use strict';
// SSH to the server as deploy. The only way hostctl touches the machine (see CLAUDE.md).

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const YAML = require('yaml');

// The address in the server.yaml that comes with sitekeeper (one set aside for documentation).
const EXAMPLE_IPV4 = '203.0.113.10';

// Only the host keys pinned in server/known_hosts are trusted: a changed key stops hostctl instead of
// being accepted. Forward slashes and quotes so the path works for Windows' and Git Bash's ssh alike.
const { SERVER_CONFIG } = require('./paths');
const KNOWN_HOSTS = path.join(SERVER_CONFIG, 'known_hosts').replace(/\\/g, '/');

// On Windows, Windows' own ssh.exe: the passphrase of deploy's key is kept by Windows' ssh-agent,
// which Git's ssh can't talk to.
function sshBinary({ platform = process.platform, root = process.env.SystemRoot || 'C:\\Windows' } = {}) {
  if (platform !== 'win32') return 'ssh';
  const exe = path.join(root, 'System32', 'OpenSSH', 'ssh.exe');
  return fs.existsSync(exe) ? exe : 'ssh';
}

// ssh-keygen, ssh-keyscan: the ones that come with that ssh.
function sshTool(name) {
  const ssh = sshBinary();
  return ssh === 'ssh' ? name : path.join(path.dirname(ssh), `${name}.exe`);
}

// deploy's own key (~/.ssh/sitekeeper_deploy) when it exists; otherwise ssh picks its default key.
// IdentitiesOnly: offer this key and no other. With a passphrase, only ssh-agent can use it
// (BatchMode never asks).
const DEPLOY_KEY = 'sitekeeper_deploy';
function keyArgs(home = os.homedir()) {
  const key = path.join(home, '.ssh', DEPLOY_KEY);
  return fs.existsSync(key) ? ['-i', key.replace(/\\/g, '/'), '-o', 'IdentitiesOnly=yes'] : [];
}

// ssh's bare "Permission denied (publickey)" doesn't say what to do about it.
function explain(stderr) {
  const err = (stderr || '').trim();
  if (err.includes(EXAMPLE_IPV4)) return `${err}\nThat is the example's address: server/server.yaml doesn't describe your server yet. Run: hostctl setup`;
  if (/Host key verification failed|No \S+ host key is known/.test(err)) return `${err}\nserver/known_hosts doesn't have this host key. A new server: hostctl server trust. If its key has changed and you didn't rebuild it, stop and find out why.`;
  if (!/Permission denied \(publickey/.test(err)) return err;
  return `${err}\nThe server didn't accept deploy's key. If it's ~/.ssh/${DEPLOY_KEY}, load it into ssh-agent: ssh-add ~/.ssh/${DEPLOY_KEY} (on Windows with Windows' own ssh-add, in PowerShell).`;
}

// Every connection's: only the pinned host keys, and no waiting for a server that's gone.
const HOST_OPTS = ['-o', `UserKnownHostsFile="${KNOWN_HOSTS}"`, '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=15'];

const SSH = sshBinary();
// Looked up each time: hostctl setup makes the key and then uses it.
const options = () => [...keyArgs(), '-o', 'BatchMode=yes', ...HOST_OPTS, '-o', 'ServerAliveInterval=15'];

function target() {
  const doc = YAML.parse(fs.readFileSync(path.join(SERVER_CONFIG, 'server.yaml'), 'utf8'));
  return `deploy@${doc.ipv4}`;
}

// Did spawnSync itself fail? EPIPE with a failed exit only means that ssh stopped before it had read all
// of its input (a refused login, say): its exit code and stderr say why.
const brokeOff = (r) => r.error && !(r.error.code === 'EPIPE' && r.status);

// Runs a bash script on the server (on stdin). Returns stdout; throws with stderr on failure.
function run(script) {
  const r = spawnSync(SSH, [...options(), target(), 'bash -s'], { input: script, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (brokeOff(r)) throw r.error;
  if (r.status !== 0) throw new Error(`on the server: ${(explain(r.stderr) || r.stdout || '').trim().split('\n').slice(-8).join('\n') || `exit ${r.status}`}`);
  return r.stdout;
}

// Runs one command on the server with a file or stream on its stdin.
function runWithInput(command, input) {
  const r = spawnSync(SSH, [...options(), target(), command], { input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (brokeOff(r)) throw r.error;
  if (r.status !== 0) throw new Error(`on the server: ${explain(r.stderr).split('\n').slice(-12).join('\n') || `exit ${r.status}`}`);
  return r.stdout;
}

// Pipes a local tar of `files` (relative to `dir`) into `remoteCommand`.
function pipeTar(dir, files, remoteCommand) {
  const host = target();
  return new Promise((resolve, reject) => {
    // Names come on stdin (-T -), with cwd set to dir, so no Windows drive letter reaches tar
    // (Git Bash's tar would read "C:" as a remote host).
    // COPYFILE_DISABLE: macOS's tar would otherwise add a ._ file for each one with extended attributes.
    const tar = spawn('tar', ['-cf', '-', '-T', '-'], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const ssh = spawn(SSH, [...options(), host, remoteCommand], { stdio: ['pipe', 'pipe', 'pipe'] });
    let tarErr = '';
    let sshErr = '';
    tar.stderr.on('data', (d) => { tarErr += d; });
    ssh.stderr.on('data', (d) => { sshErr += d; });
    ssh.stdout.on('data', () => {});
    // Either end may stop early (a refused login, a full disk): its exit code and stderr say why, not
    // the broken pipe.
    tar.stdin.on('error', () => {});
    ssh.stdin.on('error', () => {});
    tar.stdout.pipe(ssh.stdin);
    tar.stdin.end(files.join('\n') + '\n');
    const codes = {};
    let sshFirst = false;
    const finish = (who) => (code) => {
      codes[who] = code;
      if (who === 'ssh' && !('tar' in codes)) { sshFirst = true; tar.kill(); tar.stdout.destroy(); }
      if (!('tar' in codes && 'ssh' in codes)) return;
      if (codes.ssh !== 0 && (sshFirst || codes.tar === 0)) reject(new Error(`upload failed on the server (exit ${codes.ssh}): ${explain(sshErr).slice(0, 500)}`));
      else if (codes.tar !== 0) reject(new Error(`tar failed (exit ${codes.tar}): ${tarErr.trim().slice(0, 500)}`));
      else resolve();
    };
    tar.on('close', finish('tar'));
    ssh.on('close', finish('ssh'));
    tar.on('error', (e) => { ssh.kill(); reject(e); });
    ssh.on('error', (e) => { tar.kill(); reject(e); });
  });
}

// Streams a local file into `remoteCommand`'s stdin (for files too big to hold in memory).
function pipeFile(file, remoteCommand) {
  const host = target();
  return new Promise((resolve, reject) => {
    const ssh = spawn(SSH, [...options(), host, remoteCommand], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    ssh.stdout.on('data', (d) => { out += d; });
    ssh.stderr.on('data', (d) => { err += d; });
    const src = fs.createReadStream(file);
    src.on('error', (e) => { ssh.kill(); reject(e); });
    ssh.stdin.on('error', () => {}); // the server may stop reading early (a refused file); its exit says why
    src.pipe(ssh.stdin);
    ssh.on('error', reject);
    ssh.on('close', (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`on the server: ${explain(err).split('\n').slice(-12).join('\n') || `exit ${code}`}`));
    });
  });
}

module.exports = { run, runWithInput, pipeTar, pipeFile, options, HOST_OPTS, KNOWN_HOSTS, EXAMPLE_IPV4, sshBinary, sshTool, keyArgs, explain };
