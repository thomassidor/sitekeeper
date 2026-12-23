#!/bin/bash
# The first setup on a real server: a fresh Ubuntu 26.04 machine (its cloud image, in qemu), set up by
# drive.py through ssh, bootstrap.sh and all. Hetzner's API and DNS are the stand-in's. For the pull requests'
# checks (.github/workflows/checks.yml), on a machine that is thrown away: it needs root and KVM.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CODE="$(cd "$HERE/../.." && pwd)"
IP=127.0.0.2 # the "server's" address: ports 22, 80 and 443 there lead into the machine
IMAGES=https://cloud-images.ubuntu.com/releases/26.04/release
IMAGE=ubuntu-26.04-server-cloudimg-amd64.img

case "${1:-}" in
  order)
    # The server is ordered with this public key, and starts: what Hetzner does with "Add SSH key".
    # The second part is only for the test. There is no public domain here, so no certificate from Let's
    # Encrypt: once the "nameservers are switched", Caddy makes its own, and its root goes to the driver.
    cat > user-data <<EOF
#cloud-config
disable_root: false
users:
  - name: root
    ssh_authorized_keys: ["$2"]
write_files:
  - path: /root/test-certificates
    permissions: "0755"
    content: |
      #!/bin/bash
      until [ -e /srv/uploads/switched ]; do sleep 1; done
      sed -i '0,/^{/s//{\n\tlocal_certs\n\tskip_install_trust/' /etc/caddy/Caddyfile
      systemctl reload caddy
      until [ -e /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt ]; do sleep 1; done
      install -m 644 /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt /srv/uploads/root.crt
runcmd:
  - systemd-run --unit=test-certificates /root/test-certificates
EOF
    printf 'instance-id: first-setup\nlocal-hostname: ubuntu-4gb-hel1-1\n' > meta-data
    cloud-localds seed.img user-data meta-data
    fwd=""
    for port in 22 80 443; do fwd="$fwd,hostfwd=tcp:$IP:$port-:$port"; done
    qemu-system-x86_64 -enable-kvm -cpu host -smp 2 -m 3072 -display none -serial file:console.log \
      -drive file=disk.img,if=virtio -drive file=seed.img,if=virtio,format=raw \
      -nic "user,model=virtio-net-pci$fwd" -daemonize -pidfile qemu.pid
    ;;
  switch)
    ssh_deploy() { ssh -i ~/.ssh/sitekeeper_deploy -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "deploy@$IP" "$@"; }
    ssh_deploy 'touch /srv/uploads/switched; for i in $(seq 60); do [ -s /srv/uploads/root.crt ] && exit 0; sleep 1; done; exit 1'
    ssh_deploy 'cat /srv/uploads/root.crt' > ca.crt
    ;;
  '')
    [ "$(id -u)" = 0 ] && [ -e /dev/kvm ] || { echo "needs root and /dev/kvm" >&2; exit 1; }
    W="$(mktemp -d)"
    cd "$W"
    trap 'if [ -s qemu.pid ]; then kill "$(cat qemu.pid)"; fi' EXIT
    curl -fsSL --retry 3 -O "$IMAGES/$IMAGE" -O "$IMAGES/SHA256SUMS"
    grep " \*\?$IMAGE\$" SHA256SUMS | sha256sum -c -
    mv "$IMAGE" disk.img
    qemu-img resize -q disk.img 12G
    mkdir home mine
    # drive.py runs these two with an argument or none, from here.
    for s in order switch; do printf '#!/bin/bash\ncd %q && exec bash %q %s "$@"\n' "$W" "$HERE/vm.sh" "$s" > "$s"; chmod +x "$s"; done
    export HOME="$W/home" FIRSTSETUP_STATE="$W/state.json" NODE_OPTIONS="--require $HERE/standin.js"
    git config --global --add safe.directory '*'
    if ! python3 "$HERE/drive.py" "$W/mine" --ip "$IP" --code "$CODE" --on-order "$W/order" --on-switch "$W/switch" --ca "$W/ca.crt" --slow 900; then
      echo "--- the machine's console:"; tail -n 60 console.log || true
      exit 1
    fi
    ;;
  *) echo "usage: vm.sh" >&2; exit 1 ;;
esac
