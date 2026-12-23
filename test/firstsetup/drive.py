#!/usr/bin/env python3
"""Goes through the README's first setup as a person would: runs its commands in a terminal of their own and
types the answers. Everything outside (Hetzner, DNS, the registrar) is the stand-in's; the server is whatever
answers at --ip: the stand-in of standinserver.js, or a real Ubuntu machine (vm.sh).

  drive.py <empty folder> --ip <server> --code <sitekeeper checkout> [--on-order <command>] [--on-switch <command>] [--ca <file>]

--on-order: run when the server is "ordered", with the public key as its argument. --on-switch: run when the
nameservers are "switched". Ends with an error the first time something else than expected happens."""
import argparse, json, os, pty, re, select, subprocess, sys, time

p = argparse.ArgumentParser()
p.add_argument('folder')
p.add_argument('--ip', required=True)
p.add_argument('--code', required=True)
p.add_argument('--on-order')
p.add_argument('--on-switch')
p.add_argument('--ca', help='the certificate authority to trust once the nameservers are switched')
p.add_argument('--slow', type=int, default=60, help='how long bootstrap may take, in seconds')
o = p.parse_args()

DOMAIN = 'my-example.com'
TOKEN, READ_ONLY, DNS_TOKEN = 'a1' * 32, 'b2' * 32, 'c3' * 32
STATE = os.environ['FIRSTSETUP_STATE']
state = {
    'token': TOKEN, 'readOnlyToken': READ_ONLY, 'dnsToken': DNS_TOKEN, 'servers': [], 'firewalls': [], 'zones': [], 'switched': False,
    'before': [
        {'name': DOMAIN, 'type': 'A', 'values': ['192.0.2.80']},
        {'name': f'www.{DOMAIN}', 'type': 'CNAME', 'values': [f'{DOMAIN}.']},
        {'name': DOMAIN, 'type': 'MX', 'values': ['10 mail.old-host.example.']},
        {'name': DOMAIN, 'type': 'TXT', 'values': ['"v=spf1 include:old-host.example -all"']},
        {'name': f'default._domainkey.{DOMAIN}', 'type': 'TXT', 'values': ['"v=DKIM1; p=abc"']},
    ],
}


def change(**more):
    s = json.load(open(STATE)) if os.path.exists(STATE) else state
    s.update(more)
    json.dump(s, open(STATE, 'w'))


def fail(why, seen):
    sys.exit(f'\n\nDRIVE: {why}\n--- the last it said:\n{seen[-1500:]}')


def run(argv, talk, code=0, within=60):
    """talk: [(what it says, what we type or a function that returns it)], in order."""
    print(f'\n$ {" ".join(argv)}', flush=True)
    pid, fd = pty.fork()
    if pid == 0:
        os.chdir(o.folder)
        os.execvp(argv[0], argv)
    seen, rest = '', list(talk)
    quick, until = within, time.time() + within
    while True:
        if time.time() > until:
            fail(f'waited {within} s for {rest[0][0]!r}' if rest else f'still running after {within} s', seen)
        if select.select([fd], [], [], 0.2)[0]:
            try:
                data = os.read(fd, 65536)
            except OSError:
                data = b''
            if not data:
                break
            text = re.sub(r'\x1b\[[0-9;?]*[A-Za-z]', '', data.decode('utf8', 'replace')).replace('\r', '')
            sys.stdout.write(text)
            sys.stdout.flush()
            seen += text
            if 'Bootstrapping ' in text:  # only this may take long
                within, until = o.slow, time.time() + o.slow
            if 'The server is set up' in text:
                within, until = quick, time.time() + quick
        while rest and re.search(rest[0][0], seen):
            pattern, reply = rest.pop(0)
            seen = seen[re.search(pattern, seen).end():]
            reply = reply() if callable(reply) else reply
            if reply is not None:
                time.sleep(0.3)  # the prompt is on the screen; its reader may still be starting
                os.write(fd, (reply + '\n').encode())
            until = time.time() + within
    status = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    if rest:
        fail(f'it ended (exit {status}) without saying {rest[0][0]!r}', seen)
    if status != code:
        fail(f'exit {status}, not {code}', seen)


def order():
    key = open(os.path.expanduser('~/.ssh/sitekeeper_admin.pub')).read().strip()
    if o.on_order:
        subprocess.run([o.on_order, key], check=True)
    change(servers=[{
        'id': 4711, 'name': 'ubuntu-4gb-hel1-1', 'status': 'running', 'created': '2026-01-01T00:00:00+00:00',
        'server_type': {'name': 'cx23'}, 'location': {'name': 'hel1'},
        'image': {'os_flavor': 'ubuntu', 'description': 'Ubuntu 26.04'},
        'public_net': {'ipv4': {'ip': o.ip}, 'ipv6': {'ip': '2001:db8:7::/64'}},
        'backup_window': None, 'protection': {'delete': False, 'rebuild': False},
    }])
    return ''


change()
git = ['git', '-c', 'protocol.file.allow=always']
subprocess.run(git + ['init', '-q'], cwd=o.folder, check=True)
subprocess.run(git + ['submodule', 'add', '-q', o.code, 'sitekeeper'], cwd=o.folder, check=True)
subprocess.run(['npm', 'ci', '--silent', '--prefix', 'sitekeeper'], cwd=o.folder, check=True)

# Nothing there yet, and no terminal: it only looks.
r = subprocess.run(['node', 'sitekeeper/bin/hostctl', 'setup', '--check'], cwd=o.folder, capture_output=True, text=True)
assert r.returncode == 1 and 'Nothing is set up here yet' in r.stdout, r

PASS, SUDO = 'a passphrase of my own', 'correct-horse-battery-7'
REAL = bool(o.on_order)  # a machine of its own; without one, the stand-in ssh plays the server
talk = [
    (r'Paste the token', 'nonsense'),
    (r"doesn't look like a token", None),
    (r'Paste the token', READ_ONLY),
    (r'can only read', None),
    (r'Paste the token', TOKEN),
    (r'The token works', None),
    (r'Enter passphrase[^\n]*: ', PASS),
    (r'Enter same passphrase[^\n]*: ', PASS),
    (r'no server in this project yet[\s\S]*ssh-ed25519 \S+ sitekeeper_admin[\s\S]*Press Enter', order),
    (r'Which one\?', '1'),
    (r'daily backup image', 'y'),
    (r'ssh-ed25519  SHA256:[\s\S]*Trust them\?', 'y'),
]
if REAL:
    talk += [
        (r"Enter passphrase for key[^\n]*: ", PASS),
        # The first time the two don't match: it asks again.
        (r'New password: ', SUDO),
        (r'Retype new password: ', 'something else'),
        (r'Once more', None),
    ]
password = [(r'New password: ', SUDO), (r'Retype new password: ', SUDO)]
if not REAL:
    # The stand-in's first bootstrap stops halfway, when hostctl's own login works already. That isn't done.
    run(['node', 'sitekeeper/bin/hostctl', 'setup'], talk + password + [(r'bootstrap ended with exit 1', None)], code=1)
    run(['bin/hostctl', 'setup', '--check'], [(r'next  \[7/12\]', None)], code=1)
    talk = [(r'\[6/12\][^\n]*in server/known_hosts', None)]
talk += password + [
    (r'The server is set up, and hostctl gets in', None),
    (r'turn on Hetzner backups[\s\S]*create Cloud Firewall[\s\S]*Go ahead\?', 'y'),
    (r'Domain \(like example.com\): ', f'https://www.{DOMAIN}/'),
    (r"second project's token[^\n]*: ", TOKEN),
    (r"the server's own project", None),
    (r"second project's token[^\n]*: ", DNS_TOKEN),
    (r'Saved in \.env as HETZNER_TOKEN_DNS', None),
    (r'192\.0\.2\.80[\s\S]*Kept from[\s\S]*old-host[\s\S]*_domainkey[\s\S]*Go ahead\?', 'y'),
    (r'Folder \(Enter', ''),
    (r'Live: release', None),
    (r'hydrogen\.ns\.hetzner\.com[\s\S]*It has now: ns1\.old-host\.example', None),
]
run(['node', 'sitekeeper/bin/hostctl', 'setup'], talk)

# From here on with the folder's own hostctl, as the README and setup itself say.
HOSTCTL = ['bin/hostctl']
run(HOSTCTL + ['setup', '--check'], [(r"next  \[11/12\]", None)], code=1)
run(HOSTCTL + ['site', 'live', DOMAIN], [(r'goes to 192\.0\.2\.80, not', None)], code=1)
if o.on_switch:
    subprocess.run([o.on_switch], check=True)
if o.ca:
    os.environ['NODE_EXTRA_CA_CERTS'] = o.ca
change(switched=True)
run(HOSTCTL + ['setup'], [(r'it answers \(200\)', None), (rf'All set up: https://{DOMAIN}/', None), (r'What now', None)], within=200)
run(HOSTCTL + ['setup'], [(r'All set up', None)])
run(HOSTCTL + ['setup', '--check'], [(r'All set up', None)])

# Using it: a new version of the site, and back.
page = os.path.join(o.folder, 'public', DOMAIN, 'index.html')
text = open(page).read()
open(page, 'w').write(text.replace('It works.', 'Second version.'))
run(HOSTCTL + ['check'], [(r'1 zone\(s\), 1 site\(s\)', None)])
time.sleep(1)  # releases are named by the second
run(HOSTCTL + ['deploy', DOMAIN, '--dir', f'public/{DOMAIN}'], [(r'1 to upload', None), (r'Live: release', None)])
run(HOSTCTL + ['rollback', DOMAIN], [(r'live release', None)])

if REAL:
    # Root is locked out now; later changes go through admin and the sudo password.
    # (No passphrase is asked for: the server says no to the key itself.)
    run(HOSTCTL + ['server', 'bootstrap', '--first'], [(r'Permission denied[\s\S]*server bootstrap --run', None)], code=1)

    # Copies outside the server, as docs/setup-by-hand.md has them, with this machine as the NAS: an app that
    # only has a database and a file, no container.
    folder = lambda *a: os.path.join(o.folder, *a)
    put = lambda f, text, mode='w': (os.makedirs(os.path.dirname(folder(f)), exist_ok=True), open(folder(f), mode).write(text))
    example = folder('sitekeeper', 'examples', 'server', 'apps', 'tallykeeper')
    put('server/server.yaml', '\napp_registry: ghcr.io/example\n', 'a')
    put('server/apps/tallykeeper/app.yaml', open(f'{example}/app.yaml').read() + '\nbackup_files: [photos]\n')
    put('server/apps/tallykeeper/compose.yaml', re.sub(r'image: ghcr\.io/[a-z0-9-]+/', 'image: ghcr.io/example/', open(f'{example}/compose.yaml').read()))
    run(HOSTCTL + ['check'], [(r'1 app\(s\)', None)])
    copies = '/srv/copies'
    os.makedirs(copies)
    host_key = next(l for l in open(folder('server', 'known_hosts')) if ' ssh-ed25519 ' in l).split()[2]
    fetch = ['sh', '/usr/local/etc/sitekeeper-backups/fetch-backups.sh']
    made = subprocess.run(['sh', folder('sitekeeper', 'nas', 'fetch-backups.sh'), 'setup', copies, o.ip, 'ssh-ed25519', host_key], check=True, capture_output=True, text=True).stdout
    put('server/authorized_keys.offsite', re.search(r'^ssh-ed25519 .*$', made, re.M).group(0) + '\n')
    run(HOSTCTL + ['server', 'bootstrap', '--run'], [(r'Enter passphrase for key[^\n]*: ', PASS), (r'(?i)\[sudo[^\n]*: ', SUDO), (r"deploy and admin can log in with their keys; root can't", None)])
    subprocess.run(['sqlite3', folder('before.db'), "CREATE TABLE t(v); INSERT INTO t VALUES('kept');"], check=True)
    os.makedirs(folder('files', 'photos'))
    put('files/photos/a.jpg', 'picture')
    subprocess.run(['tar', '-C', folder('files'), '-cf', folder('before.tar'), 'photos'], check=True)
    run(HOSTCTL + ['app', 'restore', 'tallykeeper', '--file', 'before.db'], [(r'restored', None)])
    run(HOSTCTL + ['app', 'restore', 'tallykeeper', '--files', 'before.tar'], [(r'files restored', None)])
    run(HOSTCTL + ['app', 'backup', 'tallykeeper'], [(r'backed up', None)])
    run(fetch, [(r'tallykeeper: fetched \S+ \(\d+ bytes, and its files\)', None)])
    run(fetch + ['check'], [(r'1 copies, all as they were fetched', None)])
    copy = os.path.join(copies, 'tallykeeper', os.listdir(f'{copies}/tallykeeper')[0])
    db = next(f for f in os.listdir(copy) if f.endswith('.db'))
    assert subprocess.run(['sqlite3', f'{copy}/{db}', 'SELECT v FROM t'], capture_output=True, text=True).stdout == 'kept\n'
    assert 'photos/a.jpg' in subprocess.run(['tar', '-tf', f'{copy}/files.tar'], capture_output=True, text=True).stdout
    # Its key opens nothing else there.
    for cmd in (['id'], ['deploy', 'tallykeeper', '1'], []):
        r = subprocess.run(['ssh', '-F', '/dev/null', '-i', '/usr/local/etc/sitekeeper-backups/key', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/usr/local/etc/sitekeeper-backups/known_hosts', f'offsite@{o.ip}'] + cmd, capture_output=True, text=True, stdin=subprocess.DEVNULL)
        assert r.returncode != 0 and r.stdout == '', r

# Nothing secret where git would take it, and no second key or token after all those runs.
status = subprocess.run(['git', 'status', '--short', '--ignored', '-uall'], cwd=o.folder, capture_output=True, text=True).stdout
assert '!! .env\n' in status, status
assert open(os.path.join(o.folder, '.env')).read() == f'HETZNER_TOKEN_SITES={TOKEN}\nHETZNER_TOKEN_DNS={DNS_TOKEN}\n'
assert os.stat(os.path.join(o.folder, '.env')).st_mode & 0o777 == 0o600
for f in ('authorized_keys', 'authorized_keys.admin'):
    assert open(os.path.join(o.folder, 'server', f)).read().count('\nssh-ed25519 ') == 1, f
print('\nDRIVE: from an empty folder to a live site, all as expected.')
