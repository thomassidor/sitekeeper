#!/bin/sh
# nas/install-acme.sh: gives the NAS a Let's Encrypt certificate through Hetzner DNS (no port 80).
#
# For a Synology NAS (DSM 7) whose domain's DNS is at Hetzner. Run it on the NAS as root, once
# (again later to repair or change something, such as the names). DSM has no SFTP, so copy it with cat:
#   ssh <you>@<nas> "cat > install-acme.sh" < nas/install-acme.sh
#   ssh -t <you>@<nas> sudo sh install-acme.sh "<certificate description in DSM>" "*.example.com"
# Optional: RETIRED="old.example.com ..." before sh stops renewing earlier acme.sh certificates.
#
# What it does:
# 1. Installs acme.sh at a pinned release in /usr/local/share/acme.sh, after checking the sha256 of
#    the three files it relies on, and of the release as a whole. Its config (account key, Hetzner token, certificates) goes in
#    /usr/local/etc/acme.sh, readable by root only. Both are on the system partition, so renewals
#    work even before an encrypted volume is unlocked.
# 2. Asks for a Hetzner API token, without echo, unless acme.sh has it. Use a token for a Hetzner
#    project that holds only this domain's zone, so the NAS can't touch anything else.
# 3. Issues one certificate for the given names (a wildcard is a good choice: a new app needs no
#    certificate change, and its name doesn't appear in Certificate Transparency logs), with
#    dns_hetznercloud (Let's Encrypt, DNS-01), so port 80 needn't be open. Run again with other names, it
#    issues a new one; with the same names it leaves the certificate to the renewals.
# 4. Deploys it into DSM with the synology_dsm hook and a temporary admin user (no DSM password
#    stored), replacing the certificate with the given description, so services keep using it.
# 5. Stops renewing the certificates it replaced (acme.sh --remove only renames their .conf).
# Renewal: a daily DSM scheduled task as root runs the command printed at the end.
set -euf   # -f: no globbing, so the * in the wildcard name stays as it is

VERSION=3.1.8   # tag commit 7aa68c6f06b64e2f691281386e2cdf1dc6b3850c
SUMS='b605e8d65db2002d4c54d1f065d67c3317b7758cf1fe2ebb61bbefc5635d2c7b  acme.sh
2c5cb73150228ac7500026a071896ef3bad887192e95914965cbfd2da6af3553  dnsapi/dns_hetznercloud.sh
aba67f605a5d1b30925b9b33a171b9cdcc522de64c0c601dbcc0093b5d08bb22  deploy/synology_dsm.sh'
# And the whole tag, every file (the installer copies all of them): the sha256 of their sha256sums,
# sorted by name. Taken 2026-12-15 from a download whose three files above matched.
TREE_SUM=5ef1345522ca48953e00f48e79f74b0daccdaa5999187c688e175f286d3c674c
HOME_DIR=/usr/local/share/acme.sh
CONF_DIR=/usr/local/etc/acme.sh
# Earlier certificates (by their first name), no longer renewed once the new one is in DSM.
RETIRED="${RETIRED:-}"
# Some home networks intercept DNS and block DNS-over-HTTPS, so acme.sh may not be able to check
# that its TXT record is visible; it waits instead. Hetzner's slowest nameserver took 1-2 minutes.
DNS_SLEEP=180

say() { printf '\n== %s\n' "$*"; }
die() { printf 'install-acme: %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "run it as root: sudo sh install-acme.sh \"<certificate description>\" \"<names>\""
[ $# -eq 2 ] || die "give the description of the certificate to replace, as DSM shows it (Control Panel > Security > Certificate), and the names for the certificate (e.g. \"*.example.com\"), each in quotes"
DESC=$1
NAMES=$2
[ -n "$NAMES" ] || die "no names given for the certificate"
# The hook finds the certificate by its exact description. An empty one could also match DSM's
# self-signed default certificate, so give the certificate a description in DSM first.
[ -n "$DESC" ] || die "the description is empty; give the certificate one in DSM (Certificate > select it > Edit > Description) first"
for t in curl tar sha256sum openssl synouser synogroup synosetkeyvalue; do
  command -v "$t" >/dev/null 2>&1 || [ -x "/usr/syno/sbin/$t" ] || [ -x "/usr/syno/bin/$t" ] || die "$t is missing"
done
export PATH="$PATH:/usr/syno/sbin:/usr/syno/bin"
# acme.sh refuses to run when sudo started a command containing "acme.sh" (it is worried that
# sudo kept the user's HOME). That matches this script's own name. Every path is given explicitly
# below, so act as plain root.
unset SUDO_COMMAND SUDO_USER SUDO_UID SUDO_GID
export HOME=/root
ACME="$HOME_DIR/acme.sh --home $HOME_DIR --config-home $CONF_DIR"
D="-d $(echo $NAMES | sed 's/ / -d /g')"
MAIN=${NAMES%% *}

say "1. acme.sh $VERSION"
if [ -x "$HOME_DIR/acme.sh" ] && grep -q "^VER=$VERSION\$" "$HOME_DIR/acme.sh"; then
  echo "already installed"
else
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  curl -fsSL -o "$work/acme.tar.gz" "https://github.com/acmesh-official/acme.sh/archive/refs/tags/$VERSION.tar.gz"
  tar -xzf "$work/acme.tar.gz" -C "$work"
  (cd "$work/acme.sh-$VERSION" && printf '%s\n' "$SUMS" | sha256sum -c -) || die "checksums don't match; nothing installed"
  tree=$(cd "$work/acme.sh-$VERSION" && find . -type f -exec sha256sum {} + | LC_ALL=C sort -k2 | sha256sum | cut -c1-64)
  [ "$tree" = "$TREE_SUM" ] || die "the release's files aren't the ones pinned (sum $tree); nothing installed"
  mkdir -p "$CONF_DIR" && chmod 700 "$CONF_DIR"
  # DSM mounts /tmp noexec, so the installer runs through sh rather than as ./acme.sh.
  (cd "$work/acme.sh-$VERSION" && sh ./acme.sh --install --nocron --no-profile --home "$HOME_DIR" --config-home "$CONF_DIR")
  [ -x "$HOME_DIR/acme.sh" ] || die "acme.sh did not install into $HOME_DIR"
fi
chmod 700 "$CONF_DIR"
$ACME --set-default-ca --server letsencrypt >/dev/null

say "2. Hetzner token"
if grep -q '^SAVED_HETZNER_TOKEN=' "$CONF_DIR/account.conf" 2>/dev/null; then
  echo "acme.sh has it already (in $CONF_DIR/account.conf, root only)"
else
  printf 'Paste the NAS'"'"'s Hetzner API token (its own project); it is not shown: '
  stty -echo; read -r HETZNER_TOKEN; stty echo; echo
  [ -n "$HETZNER_TOKEN" ] || die "no token given"
  export HETZNER_TOKEN
fi

say "3. Certificate for $NAMES"
# The names are read from the certificate itself. acme.sh compares them too, but with its own notes, which
# have the new names from the moment it is asked, so after a failed try it would call the old one good.
CERT="$CONF_DIR/${MAIN}_ecc/fullchain.cer"
want=$(printf '%s\n' $NAMES | tr 'A-Z' 'a-z' | sort -u)
have=
force=
if [ -f "$CERT" ]; then
  have=$(openssl x509 -in "$CERT" -noout -text | grep -o 'DNS:[^, ]*' | cut -c5- | tr 'A-Z' 'a-z' | sort -u)
  force=--force
fi
if [ "$have" = "$want" ]; then
  echo "already issued; acme.sh renews it (to force a new one: $ACME --renew $D --force)"
else
  [ -z "$force" ] || echo "the certificate there is for other names ($(echo $have)), so a new one is issued"
  $ACME --issue --dns dns_hetznercloud --dnssleep "$DNS_SLEEP" $D $force
fi

say "4. Into DSM, replacing \"$DESC\""
SYNO_USE_TEMP_ADMIN=1 SYNO_CERTIFICATE="$DESC" $ACME --deploy --deploy-hook synology_dsm $D

say "5. Earlier certificates"
for old in $RETIRED; do
  if [ -f "$CONF_DIR/${old}_ecc/$old.conf" ]; then
    $ACME --remove -d "$old" --ecc
  else
    echo "$old: not renewed (already retired)"
  fi
done

say "Done. For renewals, a DSM scheduled task (Control Panel > Task Scheduler > Create > Scheduled Task > User-defined script), user root, daily, running:"
echo "$ACME --cron"
