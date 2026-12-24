#!/bin/bash
# sitekeeper bootstrap: brings an Ubuntu server into the state hostctl expects. Run as root, by the
# owner (see `hostctl server bootstrap`). Safe to run again: every step checks before it changes.
# Plain ASCII on purpose: it may be piped through PowerShell.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
log() { printf '\n== %s\n' "$*"; }
die() { echo "bootstrap: $*" >&2; exit 1; }
keys() { grep -v '^#' "$1" | grep -v '^$'; }
# setting <key> <pattern>: a setting in server.yaml (lib/settings.js sees to it that sed reads what YAML does).
setting() { sed -n "s/^$1: *\\($2\\).*/\\1/p" "$HERE/server.yaml"; }
# In this file, what reads a pipe reads all of it (no "| head", no "| grep -q"): with pipefail, one that stops
# early fails the writer now and then, and the run with it.
# has_key <keyring> <fingerprint>
has_key() { gpg --show-keys --with-colons "$1" 2>/dev/null | grep "^fpr:::::::::$2:" > /dev/null; }
# put_key <whose> <url> <keyring> <fingerprint>: a repository's signing key, only if it is the one pinned here.
put_key() {
  curl -fsSL "$2" | gpg --dearmor --yes -o "$3.new"
  has_key "$3.new" "$4" || die "$1's signing key isn't $4"
  chmod 644 "$3.new"
  mv "$3.new" "$3"
}
# put_sudoers <name>: the lines on stdin become /etc/sudoers.d/<name>, if visudo takes them.
put_sudoers() {
  cat > "/etc/sudoers.d/$1.new"
  visudo -cqf "/etc/sudoers.d/$1.new" || die "sudoers file did not validate"
  install -m 440 -o root -g root "/etc/sudoers.d/$1.new" "/etc/sudoers.d/$1"
  rm -f "/etc/sudoers.d/$1.new"
}

[ "$(id -u)" = 0 ] || die "run this as root (or with sudo)"
[ -s "$HERE/authorized_keys" ] || die "$HERE/authorized_keys is missing; copy the whole server/ folder"
[ -n "$(keys "$HERE/authorized_keys" || true)" ] || die "$HERE/authorized_keys holds no key; add deploy's public key first"
chmod +x "$HERE"/sbin/*

export DEBIAN_FRONTEND=noninteractive

log "Packages"
# A server's first minutes: cloud-init is still at it, and Ubuntu's own first update holds apt's locks.
if command -v cloud-init >/dev/null; then timeout 300 cloud-init status --wait >/dev/null 2>&1 || true; fi
apt-get() { command apt-get -o DPkg::Lock::Timeout=300 "$@"; }
tries=0
until apt-get update -q; do
  tries=$((tries + 1))
  [ "$tries" -lt 10 ] || die "apt-get update keeps failing (see above)"
  echo "apt is busy or a mirror didn't answer; again in 15 seconds"
  sleep 15
done
apt-get install -y -q ufw unattended-upgrades bind9-dnsutils curl ca-certificates gnupg
# Apps (server/apps/): Ubuntu's Docker and compose plugin, so unattended-upgrades patches them like
# the rest; sqlite3 for the apps' nightly database backups.
apt-get install -y -q docker.io docker-compose-v2 sqlite3
# Not used here, so less to patch and fewer root services: snapd (no snaps installed), open-vm-tools
# (VMware's guest tools; Hetzner Cloud is KVM), multipath-tools (one plain virtual disk) and at
# (a setuid binary and a daemon; nothing schedules jobs with it).
# qemu-guest-agent stays: it's the agent for KVM, which Hetzner's image installs.
unused=""
for p in snapd open-vm-tools multipath-tools at; do
  dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep "install ok installed" > /dev/null && unused="$unused $p"
done
[ -z "$unused" ] || apt-get purge -y -q $unused
cat > /etc/apt/preferences.d/sitekeeper-no-snapd <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there. Keeps snapd from coming back as a dependency.
Package: snapd
Pin: release a=*
Pin-Priority: -10
EOF
if ! command -v caddy >/dev/null; then
  # Caddy from its own repository (Ubuntu's is years behind), its signing key pinned by fingerprint.
  put_key Caddy https://dl.cloudsmith.io/public/caddy/stable/gpg.key /usr/share/keyrings/caddy-stable-archive-keyring.gpg 65760C51EDEA2017CEA2CA15155B6D79CA56EA34
  curl -fsSL https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt -o /etc/apt/sources.list.d/caddy-stable.list
  chmod o+r /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q
  apt-get install -y -q caddy
fi

log "Hostname (the name in server.yaml)"
NAME="$(setting name '[a-z0-9-]*')"
[ -n "$NAME" ] || die "no name in $HERE/server.yaml"
# cloud-init knows the name the server was created with; this keeps it from putting that back at boot.
cat > /etc/cloud/cloud.cfg.d/99-sitekeeper.cfg <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
preserve_hostname: true
EOF
# /etc/hosts first, so the new name resolves (sudo looks it up) the moment it is set.
if grep -q '^127\.0\.1\.1[[:space:]]' /etc/hosts; then
  sed -i "s/^127\.0\.1\.1[[:space:]].*/127.0.1.1 $NAME/" /etc/hosts
else
  echo "127.0.1.1 $NAME" >> /etc/hosts
fi
[ "$(hostnamectl --static)" = "$NAME" ] || hostnamectl set-hostname "$NAME"
hostnamectl --static

log "cloud-init's network hotplug skips Docker's devices"
# Hetzner's image has cloud-init install a udev rule, once per server, that hands every new network device
# whose address starts with 86: (how Hetzner's private-network interfaces look) to cloud-init. Docker's veth
# and bridge devices get random addresses, so now and then one starts with 86: too; cloud-init can't set it
# up from Hetzner's metadata and cloud-init-hotplugd.service fails. The rule is made to skip Docker's
# devices first; a private network attached later is still set up.
hotplug_skip_docker() {
  [ -f "$1" ] || return 0
  grep -q '^# sitekeeper:' "$1" && return 0
  if ! grep -q '^ACTION!="add", GOTO="cloudinit_end"$' "$1"; then echo "  $1 is not the rule bootstrap.sh knows: left as it is" >&2; return 0; fi
  sed -i '/^ACTION!="add", GOTO="cloudinit_end"$/a # sitekeeper: Docker devices (veth, bridges) are not Hetzner networks; skip them\nSUBSYSTEM=="net", KERNEL=="veth*|br-*|docker*", GOTO="cloudinit_end"' "$1"
}
hotplug_skip_docker /etc/udev/rules.d/90-cloud-init-hook-hotplug.rules
udevadm control --reload-rules
if systemctl is-failed --quiet cloud-init-hotplugd.service; then
  echo "  cloud-init-hotplugd.service had failed (journalctl -u cloud-init-hotplugd); its failure is cleared"
  systemctl reset-failed cloud-init-hotplugd.service
fi

log "cloud-init waits until netplan has named the network card"
# At boot netplan-configure.service renames the card (enp1s0 to eth0 on Hetzner's Ubuntu 26.04) while
# cloud-init-local.service may be asking for an address on it under the old name. Then cloud-init's services
# fail and the boot takes 30 seconds longer (canonical/cloud-init issues 7142 and 7210). On Hetzner's image
# open-vm-tools, purged above, happened to delay cloud-init enough. The drop-in puts the two in order, and
# settle waits for udev to have done the rename. It works from the next boot on.
# Failures from before it are cleared once, by the run that installs it; later ones are for health to show.
cloud_init_after_rename() {
  local conf="$1/cloud-init-local.service.d/10-sitekeeper.conf" u
  mkdir -p "${conf%/*}"
  cat > "$conf.new" <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
[Unit]
After=netplan-configure.service

[Service]
ExecStartPre=-/usr/bin/udevadm settle --timeout=10
EOF
  if cmp -s "$conf.new" "$conf"; then rm "$conf.new"; return 0; fi
  mv "$conf.new" "$conf"
  systemctl daemon-reload
  for u in cloud-init-main cloud-init-local cloud-init-network cloud-config cloud-final; do
    if systemctl is-failed --quiet "$u.service"; then
      echo "  $u.service had failed (journalctl -u $u); its failure is cleared"
      systemctl reset-failed "$u.service"
    fi
  done
}
cloud_init_after_rename /etc/systemd/system

log "Time zone (server.yaml's timezone, UTC if none; automatic reboots happen at 04:30 in it)"
TZ_NAME="$(setting timezone '[A-Za-z0-9_+/-]*')"
TZ_NAME="${TZ_NAME:-UTC}"
# A name from before a city was renamed (Asia/Calcutta) is in a package of its own; many computers still give those.
[ -e "/usr/share/zoneinfo/$TZ_NAME" ] || apt-get install -y -q tzdata-legacy || true
[ -e "/usr/share/zoneinfo/$TZ_NAME" ] || die "unknown time zone \"$TZ_NAME\" in server.yaml"
[ "$(timedatectl show -p Timezone --value)" = "$TZ_NAME" ] || timedatectl set-timezone "$TZ_NAME"

log "Unattended upgrades: Ubuntu's security and regular updates and Caddy, with automatic reboots when needed"
cat > /etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
EOF
cat > /etc/apt/apt.conf.d/52sitekeeper-unattended-upgrades <<'EOF'
// Written by sitekeeper's bootstrap.sh; edit it there.
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-Time "04:30";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "true";
// Ubuntu's regular (non-security) updates too, so bug fixes don't pile up waiting for a person.
// apt merges this list with 50unattended-upgrades' security origins. Phased updates still arrive
// in their phase.
Unattended-Upgrade::Allowed-Origins {
  "${distro_id}:${distro_codename}-updates";
};
// Caddy faces the internet, so it updates itself too (Caddy's own repository).
Unattended-Upgrade::Origins-Pattern {
  "o=cloudsmith/caddy/stable,a=any-version";
  // duo-unix (sitekeeper-bootstrap's login_duo, when duo_user is set) from Duo's repository, whose Release
  // file names no origin.
  "site=pkg.duosecurity.com";
};
// /etc/caddy/Caddyfile is a conffile that sitekeeper changed. Without this, unattended-upgrades
// skips the caddy package rather than ask; with it, our file is kept and the package upgrades.
Dpkg::Options {
  "--force-confdef";
  "--force-confold";
};
EOF
# Ubuntu runs the upgrade at 06:00-07:00, so a reboot it needs would wait for 04:30 the next night.
# Lists at 02:30-03:00 and the upgrade at 03:30-03:45 put the reboot on the same night. apt's own
# stamps count calendar days, so these runs aren't skipped for being under 24 hours apart.
install -d /etc/systemd/system/apt-daily.timer.d /etc/systemd/system/apt-daily-upgrade.timer.d
cat > /etc/systemd/system/apt-daily.timer.d/10-sitekeeper.conf <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there. Package lists, before the upgrade.
[Timer]
OnCalendar=
OnCalendar=*-*-* 02:30
RandomizedDelaySec=30m
EOF
cat > /etc/systemd/system/apt-daily-upgrade.timer.d/10-sitekeeper.conf <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there. Done before the 04:30 automatic reboot.
[Timer]
OnCalendar=
OnCalendar=*-*-* 03:30
RandomizedDelaySec=15m
EOF
systemctl daemon-reload
systemctl restart apt-daily.timer apt-daily-upgrade.timer
systemctl enable --now unattended-upgrades >/dev/null

log "Kernel network settings"
# A server with one interface isn't a router: it never needs to send ICMP redirects. The kernel
# sends them if "all" or the interface's own setting says so, hence the glob (systemd-sysctl applies
# it to every interface, and again to any that appears later).
cat > /etc/sysctl.d/60-sitekeeper-net.conf <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.*.send_redirects = 0
EOF
/usr/lib/systemd/systemd-sysctl /etc/sysctl.d/60-sitekeeper-net.conf
for f in /proc/sys/net/ipv4/conf/*/send_redirects; do
  [ "$(cat "$f")" = 0 ] || die "$f is still on"
done

# The owner's user: admin_user in server.yaml, admin if not set.
ADMIN="$(setting admin_user '[a-z_][a-z0-9_-]*')"
ADMIN="${ADMIN:-admin}"
[ "$ADMIN" != deploy ] && [ "$ADMIN" != bootstrap ] && [ "$ADMIN" != offsite ] && [ "$ADMIN" != root ] || die "admin_user can't be $ADMIN"
log "Users: deploy (hostctl) and $ADMIN (you: sudo with a password)"
id deploy >/dev/null 2>&1 || useradd -m -s /bin/bash deploy
# Ubuntu's cloud image has a group "admin" already, and useradd won't make a user of that name without being told to use it.
if ! id "$ADMIN" >/dev/null 2>&1; then
  if getent group "$ADMIN" >/dev/null; then useradd -m -s /bin/bash -g "$ADMIN" "$ADMIN"; else useradd -m -s /bin/bash "$ADMIN"; fi
fi
usermod -aG sudo "$ADMIN"
# deploy: commands only. `restrict` turns off port, agent and X11 forwarding and ~/.ssh/rc;
# `pty` gives back a terminal for an interactive look.
# $ADMIN: its own key (authorized_keys.admin) when there is one, so the key hostctl (and any agent
# running it) uses can't log in as the user that has sudo.
ADMIN_KEYS="$HERE/authorized_keys.admin"
if [ ! -s "$ADMIN_KEYS" ] || [ -z "$(keys "$ADMIN_KEYS" || true)" ]; then
  ADMIN_KEYS="$HERE/authorized_keys"
  echo "WARNING: no key in authorized_keys.admin, so $ADMIN still shares deploy's key. Give $ADMIN its own."
fi
# put_keys <user> <home>: the keys on stdin become the user's authorized_keys. Written as that user, never
# as root: the home folder is theirs, so a symlink there (.ssh -> /etc/cron.d) would have root write to, and
# hand them, whatever it points to.
put_keys() {
  runuser -u "$1" -- sh -c 'umask 077; cd "$1" && mkdir -p .ssh && chmod 700 .ssh && cat > .ssh/authorized_keys.new && chmod 600 .ssh/authorized_keys.new && mv -T .ssh/authorized_keys.new .ssh/authorized_keys' sh "$2" \
    || die "could not write $2/.ssh/authorized_keys as $1 (is .ssh a plain folder of theirs?)"
}
keys "$HERE/authorized_keys" | sed 's/^/restrict,pty /' | put_keys deploy /home/deploy
keys "$ADMIN_KEYS" | put_keys "$ADMIN" "/home/$ADMIN"
# $ADMIN needs a password for sudo, so a stolen SSH key alone can't become root.
if ! passwd -S "$ADMIN" | awk '{exit !($2 == "P")}'; then
  [ -t 0 ] || die "$ADMIN has no password yet. Run this with ssh -t so it can ask for one."
  echo "Choose a sudo password for $ADMIN (you'll type it when running bootstrap later; nothing shows as you type):"
  tries=0
  until passwd "$ADMIN"; do
    tries=$((tries + 1))
    [ "$tries" -lt 3 ] || die "no password chosen. Nothing is lost: run bootstrap again"
    echo "Once more:"
  done
fi

log "Sites: /srv/sites/<domain>/{releases,current}, root's; deploy uploads to /srv/uploads"
# own_folders <folder>: it and every folder in it become root's, writable by no one else, so deploy can't
# put a symlink where Caddy would follow it (sitekeeper-site). Until 2026-12 they were deploy's. One folder
# at a time, from the top (find looks into a folder only after its -exec): once a folder is root's, deploy
# can't swap what is in it for a link that chown or chmod would follow. The files stay deploy's: new
# releases hardlink them.
own_folders() {
  find "$1" -type d \( ! -user root -o -perm /022 \) -exec chown -h root:root {} \; -exec chmod go-w {} \;
  [ -z "$(find "$1" -type d \( ! -user root -o -perm /022 \) -print -quit)" ] || die "$1 still has folders that aren't root's alone"
}
install -d -m 755 /srv/sites
own_folders /srv/sites
install -d -m 700 -o deploy -g deploy /srv/uploads
links=$(find /srv/sites -type l ! -regex '/srv/sites/[^/]*/current' -printf '  %p -> %l\n')
[ -z "$links" ] || printf 'WARNING: symlinks in the sites'"'"' files, which hostctl never puts there (Caddy may be serving what they point to):\n%s\n' "$links"
install -m 755 -o root -g root "$HERE/sbin/sitekeeper-site" /usr/local/sbin/sitekeeper-site
install -d -m 755 -o root -g root /etc/caddy/sites

log "sudo: deploy may only reload Caddy, and use the helpers for its config, the sites' files and the apps"
install -m 755 -o root -g root "$HERE/sbin/sitekeeper-caddy" /usr/local/sbin/sitekeeper-caddy
install -m 755 -o root -g root "$HERE/sbin/sitekeeper-app" /usr/local/sbin/sitekeeper-app
put_sudoers deploy <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
deploy ALL=(root) NOPASSWD: /usr/bin/systemctl reload caddy, /usr/local/sbin/sitekeeper-caddy, /usr/local/sbin/sitekeeper-site, /usr/local/sbin/sitekeeper-app
EOF

log "Duo (optional, duo_user in server.yaml): bootstrap runs an agent starts wait for approval in Duo Mobile"
# On: a `bootstrap` user whose keys (authorized_keys.bootstrap) can only `sudo -n sitekeeper-bootstrap`,
# which runs bootstrap.sh only after duo_user approves a push (the push doesn't name the run).
# Off (no duo_user): that user gets no keys and no sudo, and the Duo keys are deleted. Nothing else uses
# Duo: no PAM module, no ForceCommand, and /etc/duo stays as the package has it.
DUO_USER="$(setting duo_user '[A-Za-z0-9._@-]*')"
DUO_CONF=/etc/sitekeeper/duo.conf
DUO_ON=no
install -d -m 755 -o root -g root /etc/sitekeeper
if [ -n "$DUO_USER" ]; then
  # Duo's own repository, its signing key pinned by fingerprint.
  DUO_KEY_FPR=D8EC4E2058401AE5578C4B3F4B44CE3DFF696172
  DUO_KEYRING=/usr/share/keyrings/duo-archive-keyring.gpg
  has_key "$DUO_KEYRING" "$DUO_KEY_FPR" || put_key Duo https://duo.com/DUO-GPG-PUBLIC-KEY.asc "$DUO_KEYRING" "$DUO_KEY_FPR"
  CODENAME="$(. /etc/os-release && echo "$VERSION_CODENAME")"
  echo "deb [arch=amd64 signed-by=$DUO_KEYRING] https://pkg.duosecurity.com/Ubuntu $CODENAME main" > /etc/apt/sources.list.d/duosecurity.list
  if ! command -v login_duo >/dev/null; then
    apt-get update -q
    apt-get install -y -q duo-unix
  fi
  # The keys come from Duo's Admin Panel (Applications -> UNIX Application), typed here in a terminal:
  # they never pass through hostctl. Kept in duo.conf (root only); later runs keep them.
  # Nothing saved yet on the first run: no file, so empty (and not a failed pipeline, which set -e
  # and pipefail would turn into a silent exit before the keys are asked for).
  duo_get() { [ -r "$DUO_CONF" ] || return 0; sed -n "s/^$1 *= *//p" "$DUO_CONF" | sed -n 1p; }
  DUO_IKEY="$(duo_get ikey)" DUO_SKEY="$(duo_get skey)" DUO_HOST="$(duo_get host)"
  if [ -z "$DUO_SKEY" ] && [ -t 0 ]; then
    echo "Duo isn't set up. From Duo's Admin Panel (Applications -> your UNIX Application), or Enter to skip:"
    read -r -p "  Integration key: " DUO_IKEY
    if [ -n "$DUO_IKEY" ]; then
      read -r -s -p "  Secret key (not shown): " DUO_SKEY; echo
      read -r -p "  API hostname: " DUO_HOST
    fi
  fi
  if [ -n "$DUO_IKEY$DUO_SKEY$DUO_HOST" ]; then
    [[ "$DUO_IKEY" =~ ^DI[A-Z0-9]{18}$ ]] || die "the Duo integration key should be DI and 18 letters or digits"
    [[ "$DUO_SKEY" =~ ^[A-Za-z0-9]{40}$ ]] || die "the Duo secret key should be 40 letters or digits"
    [[ "$DUO_HOST" =~ ^api-[a-z0-9]+\.duosecurity\.com$ ]] || die "the Duo API hostname should be api-<something>.duosecurity.com"
    ( umask 077
      cat > "$DUO_CONF.new" <<EOF
; Written by sitekeeper's bootstrap.sh; edit it there. Only sitekeeper-bootstrap uses it.
[duo]
ikey = $DUO_IKEY
skey = $DUO_SKEY
host = $DUO_HOST
; Duo unreachable means no, not yes.
failmode = secure
; Sends the command, with the run's fingerprint, to Duo (Duo Mobile doesn't show it in the push).
pushinfo = yes
prompts = 1
EOF
    )
    mv "$DUO_CONF.new" "$DUO_CONF"
    printf '%s\n' "$DUO_USER" > /etc/sitekeeper/duo.user
    chmod 644 /etc/sitekeeper/duo.user
    DUO_ON=yes
    echo "Duo on: $DUO_USER approves runs (keys in $DUO_CONF)"
  else
    echo "Duo not set up yet: hostctl server bootstrap --duo is refused until a run from a terminal gets its keys."
  fi
  unset DUO_SKEY
else
  rm -f "$DUO_CONF" /etc/sitekeeper/duo.user /etc/apt/sources.list.d/duosecurity.list
  echo "off (no duo_user in server.yaml)"
fi
if [ "$DUO_ON" = yes ]; then
  install -m 755 -o root -g root "$HERE/sbin/sitekeeper-bootstrap" /usr/local/sbin/sitekeeper-bootstrap
  id bootstrap >/dev/null 2>&1 || useradd -m -s /bin/sh bootstrap
  { if [ -s "$HERE/authorized_keys.bootstrap" ]; then
    keys "$HERE/authorized_keys.bootstrap" | sed 's|^|restrict,command="sudo -n /usr/local/sbin/sitekeeper-bootstrap" |' || true
  fi; } | put_keys bootstrap /home/bootstrap
  echo "bootstrap: $(grep -c . /home/bootstrap/.ssh/authorized_keys || true) key(s)"
  put_sudoers bootstrap <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there. sitekeeper-bootstrap asks Duo before it runs anything.
bootstrap ALL=(root) NOPASSWD: /usr/local/sbin/sitekeeper-bootstrap
EOF
  SSH_USERS_EXTRA=" bootstrap"
else
  rm -f /etc/sudoers.d/bootstrap /usr/local/sbin/sitekeeper-bootstrap
  if [ -d /home/bootstrap/.ssh ]; then put_keys bootstrap /home/bootstrap < /dev/null; fi
  SSH_USERS_EXTRA=""
fi

log "Copies elsewhere (optional, authorized_keys.offsite): keys that can only fetch the apps' backups"
# For a machine of the owner's (nas/fetch-backups.sh). Whoever takes over this server can't reach the copies there.
if [ -s "$HERE/authorized_keys.offsite" ] && [ -n "$(keys "$HERE/authorized_keys.offsite" || true)" ]; then
  id offsite >/dev/null 2>&1 || useradd -m -s /bin/sh offsite
  # Not quoted, so sh splits the command in words, but it never runs what is in them.
  keys "$HERE/authorized_keys.offsite" | sed 's|^|restrict,command="sudo -n /usr/local/sbin/sitekeeper-app offsite $SSH_ORIGINAL_COMMAND" |' | put_keys offsite /home/offsite
  put_sudoers offsite <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
offsite ALL=(root) NOPASSWD: /usr/local/sbin/sitekeeper-app offsite *
EOF
  install -d -m 755 -o root -g root /etc/sitekeeper/offsite
  SSH_USERS_EXTRA="$SSH_USERS_EXTRA offsite"
  echo "on"
else
  rm -rf /etc/sudoers.d/offsite /etc/sitekeeper/offsite
  if [ -d /home/offsite/.ssh ]; then put_keys offsite /home/offsite < /dev/null; fi
  echo "off"
fi

log "Docker: published ports on 127.0.0.1 only, no new privileges, deploy not in the docker group"
# "ip": a port published without an address lands on 127.0.0.1, not on every interface (Docker's
# own iptables rules would bypass ufw). The compose files say 127.0.0.1 anyway (lib/apps.js).
# no-new-privileges for every container; logs in Docker's compact local format, size-capped;
# live-restore keeps containers running while dockerd restarts for an upgrade.
install -d -m 755 /etc/docker
cat > /etc/docker/daemon.json.new <<'EOF'
{
  "ip": "127.0.0.1",
  "no-new-privileges": true,
  "live-restore": true,
  "log-driver": "local",
  "log-opts": { "max-size": "10m", "max-file": "5" }
}
EOF
if cmp -s /etc/docker/daemon.json.new /etc/docker/daemon.json; then
  rm -f /etc/docker/daemon.json.new
else
  mv /etc/docker/daemon.json.new /etc/docker/daemon.json
  systemctl restart docker
fi
systemctl enable --now docker >/dev/null
if [[ " $(id -nG deploy) " = *" docker "* ]]; then gpasswd -d deploy docker; fi
# Containers may not reach Hetzner's metadata service (169.254.169.254): it hands out the server's
# details and any user data it was created with. DOCKER-USER is the chain Docker leaves to us; this
# runs after each start of dockerd (PartOf), and adds the rule only if it isn't there.
cat > /etc/systemd/system/sitekeeper-docker-metadata.service <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
[Unit]
Description=sitekeeper: containers can't reach the cloud's metadata service
After=docker.service
PartOf=docker.service
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP 2>/dev/null || iptables -I DOCKER-USER -d 169.254.169.254/32 -j DROP'
[Install]
WantedBy=docker.service
EOF
systemctl daemon-reload
systemctl enable sitekeeper-docker-metadata.service >/dev/null
systemctl restart sitekeeper-docker-metadata.service
iptables -C DOCKER-USER -d 169.254.169.254/32 -j DROP || die "containers can still reach 169.254.169.254 (no rule in DOCKER-USER)"

log "Apps: server/apps/<name> -> /etc/sitekeeper/apps/<name> (root's), data in /srv/apps/<name>/data"
install -d -m 755 -o root -g root /etc/sitekeeper/apps /srv/apps
# The apps the configuration has, for sitekeeper-app remove: it refuses these.
for src in "$HERE"/apps/*/compose.yaml; do
  if [ -f "$src" ]; then basename "$(dirname "$src")"; fi
done > /etc/sitekeeper/apps.list
for src in "$HERE"/apps/*/; do
  [ -f "$src/compose.yaml" ] || continue
  app=$(basename "$src")
  [[ "$app" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || die "odd app name: $app"
  uid=$(sed -n 's/^uid: *\([0-9]*\).*/\1/p' "$src/app.yaml")
  [[ "$uid" =~ ^[1-9][0-9]*$ ]] || die "$app: no uid in app.yaml"
  install -d -m 750 -o root -g root "/etc/sitekeeper/apps/$app"
  install -m 644 -o root -g root "$src/compose.yaml" "$src/app.yaml" "/etc/sitekeeper/apps/$app/"
  install -d -m 755 -o root -g root "/srv/apps/$app"
  install -d -m 700 -o "$uid" -g "$uid" "/srv/apps/$app/data"
  # compose refuses a missing env_file; hostctl app secret fills it in later.
  [ -e "/etc/sitekeeper/apps/$app/secrets.env" ] || install -m 600 -o root -g root /dev/null "/etc/sitekeeper/apps/$app/secrets.env"
  if ! out=$(TAG=check docker compose --project-directory "/etc/sitekeeper/apps/$app" -f "/etc/sitekeeper/apps/$app/compose.yaml" --env-file /dev/null config -q 2>&1); then
    echo "$out" >&2; die "$app: compose.yaml did not validate"
  fi
  echo "$app: installed (start it with hostctl app deploy $app --tag <tag>)"
done
for src in /etc/sitekeeper/apps/*/; do
  app=$(basename "$src")
  [ ! -d "$src" ] || grep -qxF -e "$app" /etc/sitekeeper/apps.list || echo "$app: no longer in server/apps, but still here (hostctl app remove $app)"
done
# The nightly database backups (sitekeeper-app backup --all), before the 03:30 upgrade.
cat > /etc/systemd/system/sitekeeper-app-backup.service <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
[Unit]
Description=sitekeeper: back up the apps' SQLite databases
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/sitekeeper-app backup --all
EOF
cat > /etc/systemd/system/sitekeeper-app-backup.timer <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
[Unit]
Description=sitekeeper: nightly app database backups
[Timer]
OnCalendar=*-*-* 02:00
RandomizedDelaySec=10m
Persistent=true
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now sitekeeper-app-backup.timer >/dev/null

log "Status: the server's state as JSON every minute, at a secret path for a status site (type: status)"
# sitekeeper-facts is what hostctl health asks over ssh too; sitekeeper-status judges it the same way
# and writes /srv/status/<token>.json. The token is made once, here, and never leaves the server
# except through the owner: `sudo sitekeeper-status path`. To change it, delete the token file and
# run bootstrap again. /srv/status is 711, so the file can be read by name but not found by listing.
install -m 755 -o root -g root "$HERE/sbin/sitekeeper-facts" /usr/local/sbin/sitekeeper-facts
install -m 755 -o root -g root "$HERE/sbin/sitekeeper-status" /usr/local/sbin/sitekeeper-status
if [ ! -s /etc/sitekeeper/status.token ]; then
  ( umask 077; head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > /etc/sitekeeper/status.token )
  echo "new status token (sudo sitekeeper-status path shows the address's path)"
fi
install -d -m 711 -o root -g root /srv/status
cat > /etc/systemd/system/sitekeeper-status.service <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
[Unit]
Description=sitekeeper: write the server's status file
[Service]
Type=oneshot
Nice=10
ExecStart=/usr/local/sbin/sitekeeper-status write
EOF
cat > /etc/systemd/system/sitekeeper-status.timer <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there.
[Unit]
Description=sitekeeper: the server's status file, every minute
[Timer]
OnBootSec=30s
OnUnitActiveSec=1min
AccuracySec=5s
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable --now sitekeeper-status.timer >/dev/null
systemctl start sitekeeper-status.service || die "sitekeeper-status write failed (journalctl -u sitekeeper-status)"
# (The name as a redirection, not an argument: other users can read those.)
echo "written: $(wc -c < "/srv/status/$(cat /etc/sitekeeper/status.token).json") bytes"

log "Caddy: one file per site, admin API on a socket only Caddy can use, a tighter service"
# Larger UDP buffers for HTTP/3, so Caddy doesn't need CAP_NET_ADMIN to raise them itself.
cat > /etc/sysctl.d/60-sitekeeper-quic.conf <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there. UDP buffers for HTTP/3 (quic-go's advice).
net.core.rmem_max = 7500000
net.core.wmem_max = 7500000
EOF
sysctl -q -p /etc/sysctl.d/60-sitekeeper-quic.conf

# The admin API on a Unix socket in /run/caddy (mode 0200, owner caddy) instead of 127.0.0.1:2019,
# where every local user, and anyone with an SSH tunnel, could replace the whole config.
# The global block comes first, so a site file can't bring its own global options.
cat > /etc/caddy/Caddyfile.new <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there. Sites are added with sitekeeper-caddy.
{
	admin unix//run/caddy/admin.sock
}

import /etc/caddy/sites/*.caddy
EOF
install -d -m 755 /etc/systemd/system/caddy.service.d
cat > /etc/systemd/system/caddy.service.d/10-sitekeeper.conf.new <<'EOF'
# Written by sitekeeper's bootstrap.sh; edit it there. Tightens Caddy's packaged service.
[Service]
RuntimeDirectory=caddy
RuntimeDirectoryMode=0750
NoNewPrivileges=true
AmbientCapabilities=
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
ProtectSystem=strict
ReadWritePaths=/var/lib/caddy -/var/log/caddy
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectKernelLogs=true
ProtectControlGroups=true
ProtectClock=true
ProtectHostname=true
RestrictNamespaces=true
RestrictRealtime=true
RestrictSUIDSGID=true
LockPersonality=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
SystemCallArchitectures=native
EOF
DROPIN=/etc/systemd/system/caddy.service.d/10-sitekeeper.conf
if cmp -s /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile && cmp -s "$DROPIN.new" "$DROPIN"; then
  rm -f /etc/caddy/Caddyfile.new "$DROPIN.new"
  echo "unchanged"
else
  cp -a /etc/caddy/Caddyfile /etc/caddy/Caddyfile.previous
  if [ -e "$DROPIN" ]; then cp -a "$DROPIN" "$DROPIN.previous"; else rm -f "$DROPIN.previous"; fi
  put_back() {
    mv /etc/caddy/Caddyfile.previous /etc/caddy/Caddyfile
    if [ -e "$DROPIN.previous" ]; then mv "$DROPIN.previous" "$DROPIN"; else rm -f "$DROPIN"; fi
    systemctl daemon-reload
  }
  mv /etc/caddy/Caddyfile.new /etc/caddy/Caddyfile
  mv "$DROPIN.new" "$DROPIN"
  if ! out=$(runuser -u caddy -- env HOME=/var/lib/caddy caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile 2>&1); then
    echo "$out" | tail -n 20 >&2
    put_back
    die "the new Caddyfile did not validate; the old config is back and Caddy was not touched"
  fi
  # Its admin API answers with the configuration it runs, and it answers visitors if that has a live site: on a
  # new server, without one, it listens on no port yet.
  caddy_answers() {
    local running
    running="$(curl -s --max-time 10 --unix-socket /run/caddy/admin.sock http://localhost/config/)" && [ -n "$running" ] || return 1
    [[ "$running" != *'":443"'* ]] || curl -s -o /dev/null --max-time 10 http://127.0.0.1/
  }
  # A restart, not a reload: the admin API moves and the service settings change (about a second
  # without answers; certificates come from disk).
  systemctl daemon-reload
  if ! systemctl restart caddy || ! sleep 2 || ! systemctl is-active -q caddy \
     || ! caddy_answers; then
    journalctl -u caddy -n 20 --no-pager >&2 || true
    put_back
    systemctl restart caddy
    die "Caddy did not come back with the new settings; the old config is back and Caddy restarted with it"
  fi
  rm -f /etc/caddy/Caddyfile.previous "$DROPIN.previous"
  echo "Caddy restarted: admin API on /run/caddy/admin.sock, service tightened"
fi
if curl -s -o /dev/null --max-time 3 http://127.0.0.1:2019/config/; then
  die "something still answers on 127.0.0.1:2019"
fi

log "Firewall (ufw, alongside Hetzner's Cloud Firewall)"
ufw allow OpenSSH >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443 >/dev/null
ufw --force enable >/dev/null

log "SSH: keys only, no root, only deploy and $ADMIN (and bootstrap with Duo, and offsite), no X11 or agent forwarding"
# put_sshd <file>: the settings on stdin become <file>, if sshd takes its whole config with them. If not, the
# file that was there comes back (or none, if there was none) and the run stops before the reload: a config
# sshd refuses would keep everyone out from its next start. (sshd reads only *.conf in the folder.)
put_sshd() {
  cat > "$1.new"
  rm -f "$1.previous"
  if [ -e "$1" ]; then cp -a "$1" "$1.previous"; fi
  mv "$1.new" "$1"
  if sshd -t; then rm -f "$1.previous"; return 0; fi
  if [ -e "$1.previous" ]; then mv "$1.previous" "$1"; else rm -f "$1"; fi
  sshd -t || die "sshd refuses its config, also without this run's change to $1, which is undone. sshd still runs with the settings it had, but may not start again: stay logged in, and mend what it names above before the server reboots"
  die "sshd refused the new $1; what was there before is back, and sshd was not touched"
}
# 01- so these win over anything later in sshd_config.d and over sshd_config's own lines after
# its Include (the first value sshd reads is used).
put_sshd /etc/ssh/sshd_config.d/01-sitekeeper.conf <<EOF
# Written by sitekeeper's bootstrap.sh; edit it there.
PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
AllowUsers deploy $ADMIN$SSH_USERS_EXTRA
X11Forwarding no
AllowAgentForwarding no
EOF
systemctl try-reload-or-restart ssh

log "What tonight's unattended upgrade would take (dry run, changes nothing)"
unattended-upgrade --dry-run -v 2>&1 | grep -iE 'Allowed origins|caddy|conffile|Packages that will be upgraded' | cut -c1-300 || echo "(nothing to upgrade, or check /var/log/unattended-upgrades)"

log "Upgrade schedule (lists, then the upgrade, then the 04:30 reboot if one is needed)"
systemctl list-timers apt-daily.timer apt-daily-upgrade.timer --no-pager | sed -n 1,3p

log "Done"
echo "deploy and $ADMIN can log in with their keys; root can't."
[ "$DUO_ON" = no ] || echo "bootstrap can only start a run that $DUO_USER approves in Duo Mobile."
if [ -e /var/run/reboot-required ]; then
  echo "A reboot is pending. It happens automatically at 04:30 ($TZ_NAME), or run: sudo reboot"
fi
