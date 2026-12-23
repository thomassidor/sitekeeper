#!/bin/bash
# The first setup on a real server: a fresh Ubuntu 26.04 machine (its cloud image, in qemu), set up by
# drive.py through ssh, bootstrap.sh and all. Hetzner's API and DNS are the stand-in's. For the pull requests'
# checks (.github/workflows/checks.yml), on a machine that is thrown away: it needs root and KVM.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
CODE="$(cd "$HERE/../.." && pwd)"
IP=10.77.0.2 # the server's address, on a network of its own with this machine (10.77.0.1)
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
    cat > network <<EOF
version: 2
ethernets:
  main:
    match: { macaddress: "52:54:00:77:00:02" }
    addresses: [$IP/24]
    routes: [{ to: default, via: 10.77.0.1 }]
    nameservers: { addresses: [1.1.1.1, 8.8.8.8] }
EOF
    cloud-localds --network-config=network seed.img user-data meta-data
    ip tuntap add dev sk0 mode tap
    ip addr add 10.77.0.1/24 dev sk0
    ip link set sk0 up
    sysctl -q -w net.ipv4.ip_forward=1
    iptables -t nat -A POSTROUTING -s 10.77.0.0/24 ! -d 10.77.0.0/24 -j MASQUERADE
    iptables -I FORWARD -i sk0 -j ACCEPT
    iptables -I FORWARD -o sk0 -j ACCEPT
    qemu-system-x86_64 -enable-kvm -cpu host -smp 2 -m 3072 -display none -serial file:console.log \
      -drive file=disk.img,if=virtio -drive file=seed.img,if=virtio,format=raw \
      -nic tap,ifname=sk0,script=no,downscript=no,model=virtio-net-pci,mac=52:54:00:77:00:02 -daemonize -pidfile qemu.pid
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
