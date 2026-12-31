#!/bin/sh
# nas/fetch-backups.sh: fetches the newest backup of each app's database from the server, every night, and
# keeps old ones for months. For a Synology NAS (DSM 7) or any other machine of yours with ssh.
#
# The server can't reach the copies: this side logs in there, with a key that can fetch backups and nothing
# else, and decides itself what is kept. Whoever takes over the server, or your account where it is, can't
# delete or change a copy that is already here.
#
# Set up, as root, with an existing folder only you can open, and the server's address and ssh-ed25519 host key
# (both are in server/known_hosts). DSM has no SFTP, so copy the script with cat:
#   ssh <you>@<nas> "cat > fetch-backups.sh" < nas/fetch-backups.sh
#   ssh -t <you>@<nas> sudo sh fetch-backups.sh setup <folder> <address> ssh-ed25519 <host key>
# It makes the key, and prints its public half for server/authorized_keys.offsite (then: a bootstrap run) and
# the command for a daily task. Run it again to change something or to put a newer version of this script in
# place; the key stays, and so does how much is kept.
# To keep more or fewer copies than 14 days and 12 months, add two numbers: ... <host key> <days> <months>
#
#   fetch-backups.sh          fetch what is new, check it, then delete what is too old. Exit 1 if any app failed
#   fetch-backups.sh check    read every copy again and compare it with the sums taken when it was fetched
#
# What is kept: <folder>/<app>/<day>/, with the database, files.tar if the app has backup_files, and SHA256SUMS.
# The newest KEEP_DAYS of them, and the first of each month for the newest KEEP_MONTHS months (setup's last two
# numbers; these if it got none). Counted in copies, not by the clock: when nothing new comes, nothing goes.
set -euf   # -f: no globbing

KEEP_DAYS=14
KEEP_MONTHS=12
CONF_DIR=/usr/local/etc/sitekeeper-backups
# No one file may be larger, so a server gone wrong can't fill the disk in a night.
MAX=$((32 * 1024 * 1024 * 1024))

say() { printf '%s\n' "$*"; }
die() { printf 'fetch-backups: %s\n' "$*" >&2; exit 1; }
matches() { printf '%s\n' "$1" | grep -Eqx -e "$2"; }

[ "$(id -u)" = 0 ] || die "run it as root"
umask 077
USAGE="<folder> <server address> ssh-ed25519 <host key> [<days> <months>]"
# In the folder, made by setup: without it the folder is not the one meant, or its volume isn't there yet.
MARK=.sitekeeper-backups

# What setup was told to keep, if it was.
how_many() {
  [ -f "$CONF_DIR/keep" ] || return 0
  read -r KEEP_DAYS KEEP_MONTHS < "$CONF_DIR/keep"
  matches "$KEEP_DAYS $KEEP_MONTHS" '[1-9][0-9]{0,3} (0|[1-9][0-9]{0,2})' || die "odd numbers in $CONF_DIR/keep; run setup again"
}

setup() {
  [ $# -eq 4 ] || [ $# -eq 6 ] || die "usage: fetch-backups.sh setup $USAGE"
  matches "$1" '/[A-Za-z0-9_./ -]+' || die "the folder has to be a full path of plain characters"
  [ -d "$1" ] || die "$1 doesn't exist: make it first (on a Synology NAS a shared folder only you can open)"
  matches "$2" '[A-Za-z0-9.:-]+' || die "not an address: $2"
  [ "$3" = ssh-ed25519 ] && matches "$4" '[A-Za-z0-9+/=]{60,80}' || die "not an ssh-ed25519 host key"
  # At least one day: a copy that was just fetched is never the one to go.
  [ $# -eq 4 ] || matches "$5 $6" '[1-9][0-9]{0,3} (0|[1-9][0-9]{0,2})' || die "not a number of days (from 1) and of months (from 0): $5 $6"
  mkdir -p "$CONF_DIR"
  chmod 700 "$CONF_DIR"
  [ -f "$CONF_DIR/key" ] || ssh-keygen -q -t ed25519 -N '' -C fetch-backups -f "$CONF_DIR/key"
  printf '%s %s %s\n' "$2" "$3" "$4" > "$CONF_DIR/known_hosts"
  printf '%s\n' "$2" > "$CONF_DIR/server"
  printf '%s\n' "$1" > "$CONF_DIR/folder"
  [ $# -eq 4 ] || printf '%s %s\n' "$5" "$6" > "$CONF_DIR/keep"
  : > "$1/$MARK"
  cp "$0" "$CONF_DIR/fetch-backups.sh.new"
  mv "$CONF_DIR/fetch-backups.sh.new" "$CONF_DIR/fetch-backups.sh"
  how_many
  say "Set up. It keeps the newest $KEEP_DAYS copies, and the first of each month for $KEEP_MONTHS months."
  say "Its public key, a line for server/authorized_keys.offsite:"
  say ""
  cat "$CONF_DIR/key.pub"
  say ""
  say "After the bootstrap run that puts it on the server, a daily task as root, some hours after 02:00 there"
  say "(DSM: Control Panel > Task Scheduler > Create > Scheduled Task > User-defined script):"
  say "sh $CONF_DIR/fetch-backups.sh"
}

# Only this key, only the pinned host key, and nothing from anyone's ssh settings. HostKeyAlgorithms: DSM's ssh
# asks for the server's ECDSA key first, which isn't the pinned one, and then takes it for a changed key.
server() {
  ssh -F /dev/null -i "$CONF_DIR/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes \
    -o HostKeyAlgorithms=ssh-ed25519 \
    -o UserKnownHostsFile="$CONF_DIR/known_hosts" -o GlobalKnownHostsFile=/dev/null \
    -o ConnectTimeout=20 -o ServerAliveInterval=15 "offsite@$SERVER" "$@" < /dev/null
}
sum() { sha256sum < "$1" | cut -c1-64; }

# fetch <app>/<backup> <bytes> <sha256> <db or db+files>: into a folder next to the copies, which becomes
# today's copy once all of it is there and checked.
fetch() {
  app=${1%%/*} file=${1#*/}
  dir=$FOLDER/$app
  new=$dir/.new
  if [ -f "$dir/$TODAY/SHA256SUMS" ] && [ -f "$dir/$TODAY/$file" ]; then
    server "done" "$1" && say "$app: $file is here already"
    return
  fi
  [ "$2" -le "$MAX" ] || { say "$app: $file is over $MAX bytes"; return 1; }
  rm -rf "$new"
  mkdir -p "$new" || return 1
  server get "$1" | head -c "$2" > "$new/$file" || return 1
  [ "$(sum "$new/$file")" = "$3" ] || { say "$app: $file didn't arrive as the server has it"; return 1; }
  if [ "$4" = db+files ]; then
    # Its exit status in a file: a pipe has only its last command's.
    { server files "$app"; echo $? > "$new/.exit"; } | head -c "$MAX" > "$new/files.tar"
    [ "$(cat "$new/.exit")" = 0 ] && tar -tf "$new/files.tar" > /dev/null || { say "$app: its files didn't arrive whole"; return 1; }
    rm "$new/.exit"
    (cd "$new" && sha256sum "$file" files.tar > SHA256SUMS) || return 1
  else (cd "$new" && sha256sum "$file" > SHA256SUMS) || return 1; fi
  rm -rf "$dir/.old"
  [ ! -e "$dir/$TODAY" ] || mv "$dir/$TODAY" "$dir/.old" || return 1
  mv "$new" "$dir/$TODAY" || return 1
  rm -rf "$dir/.old"
  # Only now: the server's word that a copy exists is what hostctl health goes by.
  server "done" "$1" || return 1
  say "$app: fetched $file ($2 bytes$([ "$4" = db ] || echo ', and its files'))"
}

copies() { ls -1 "$1" | grep -Ex '[0-9]{4}-[0-9]{2}-[0-9]{2}' | LC_ALL=C sort || true; }

prune() {
  copies "$1" | awk -v days="$KEEP_DAYS" -v months="$KEEP_MONTHS" '
    { day[NR] = $0; m = substr($0, 1, 7); if (!(m in first)) { first[m] = $0; month[++n] = m } }
    END {
      for (i = NR - days + 1; i <= NR; i++) if (i > 0) keep[day[i]]
      for (i = n - months + 1; i <= n; i++) if (i > 0) keep[first[month[i]]]
      for (i = 1; i <= NR; i++) if (!(day[i] in keep)) print day[i]
    }' | while read -r old; do
    rm -rf "${1:?}/$old"
    say "${1##*/}: deleted the copy of $old"
  done
}

if [ "${1:-}" = setup ]; then shift; setup "$@"; exit; fi

[ -f "$CONF_DIR/folder" ] || die "not set up yet (fetch-backups.sh setup)"
how_many
SERVER=$(cat "$CONF_DIR/server")
FOLDER=$(cat "$CONF_DIR/folder")
[ -f "$FOLDER/$MARK" ] || die "$FOLDER isn't there (is its volume locked?)"
bad=
case "${1:-}" in
  '')
    TODAY=$(date +%Y-%m-%d)
    list=$(server list) || die "the server gave no list of backups"
    [ -n "$list" ] || die "the server has no backup to fetch"
    while read -r id size sha what; do
      # What comes from the server becomes file names here, so only what a backup looks like.
      if ! matches "$id $size $sha $what" '[a-z][a-z0-9-]{0,30}/[A-Za-z0-9_][A-Za-z0-9_.-]*-[0-9]{8}T[0-9]{6}Z\.db [0-9]{1,15} [0-9a-f]{64} db(\+files)?'; then
        bad="$bad (an odd line in the list)"
      elif fetch "$id" "$size" "$sha" "$what"; then prune "$FOLDER/${id%%/*}"
      else bad="$bad ${id%%/*}"; fi
    done <<EOF
$list
EOF
    [ -z "$bad" ] || die "not fetched:$bad" ;;
  check)
    n=0
    for app in $(ls -1 "$FOLDER" | grep -Ex '[a-z][a-z0-9-]{0,30}' || true); do
      for day in $(copies "$FOLDER/$app"); do
        n=$((n + 1))
        (cd "$FOLDER/$app/$day" && sha256sum -c SHA256SUMS > /dev/null) || bad="$bad $app/$day"
      done
    done
    [ -z "$bad" ] || die "damaged:$bad"
    say "$n copies, all as they were fetched" ;;
  *) die "usage: fetch-backups.sh [check | setup $USAGE]" ;;
esac
