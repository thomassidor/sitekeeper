# sitekeeper

A small hosting platform kept in git: DNS zones at Hetzner, one Hetzner Cloud server running [Caddy](https://caddyserver.com), and static sites on it. Everything is changed through one command-line tool, `hostctl`, so the repository can always rebuild the platform.

It's written to be operated by a coding agent such as Claude Code, with a person approving anything risky. [`CLAUDE.md`](CLAUDE.md) is the agent's operating manual. It works just as well by hand.

## What it does

- **DNS as YAML.** One file per zone in `dns/`. `hostctl dns plan` diffs it against Hetzner's DNS API, and `hostctl dns apply` pushes it. Mail records (MX, SPF, DKIM, DMARC) need an explicit `--mail`. `dns verify` compares the old and new nameservers' authoritative answers before you switch a domain over.
- **A hardened server from a script.** `server/bootstrap.sh` brings a fresh Ubuntu server into shape. You run it, as root:
  - users: a `deploy` user that only hostctl uses (key `restrict`ed, sudo limited to reloading Caddy), and an `admin` user with its own key and a sudo password
  - SSH: keys only, root login off
  - updates: unattended upgrades with automatic reboots, Caddy included
  - firewall: ufw
  - Caddy: its admin API on a Unix socket only Caddy can use, and a tightened systemd unit

  `hostctl server plan/apply` keeps the Hetzner side in line with `server/server.yaml`: name, backups, delete protection and Cloud Firewall.
- **Static deploys without rsync.** `hostctl deploy <domain> --dir dist`:
  - compares sha256 manifests and uploads only the changed files, with `tar` over `ssh`, into a new hardlinked release
  - checks every file on the server, then switches a `current` symlink atomically
  - keeps three releases; `hostctl rollback` switches back
  - works from Windows as well as Linux
- **Preview before going live.** A site with `live: false` is served only on the server's `127.0.0.1:8080`, next to the live site of the same name. `hostctl site check --compare live` compares the two.
- **A constrained Caddy.** Site configs are generated from `sites/<domain>/site.yaml`. They're installed through `sitekeeper-caddy`, a root helper that accepts only files shaped the way hostctl generates them, then validates the config and reloads Caddy.
- **One health check.** `hostctl health` checks every live site and certificate, domain expiry and delegation, DNS drift, the server (updates, pending reboots, services, stray symlinks) and Hetzner backups. It optionally checks a Synology NAS too, whose names are CNAMEs to `*.synology.me`.
- **Extras:**
  - `hostctl nordicway export` takes a read-only export of a cPanel account, and `dns import` turns its zones into YAML, for moving off shared hosting
  - `nas/install-acme.sh` gives a Synology NAS a Let's Encrypt certificate through Hetzner DNS, so port 80 can stay closed at home

## Requirements

- Node.js 20+ (one dependency: `yaml`), plus `ssh` and `tar` on your PC. Windows (PowerShell or Git Bash) and Linux both work.
- A Hetzner Cloud account, with one API token per project. Keeping a home domain in its own project limits what its token can touch.
- An Ubuntu server at Hetzner. It was developed on Ubuntu 26.04.

## Setup

```
npm install
npm test
cp .env.example .env               # add your Hetzner token(s)
bin/hostctl doctor                 # checks the tokens and lists your zones and servers
```

1. Fill in `server/server.yaml` with your server's id, name, addresses and project.
2. Make two SSH keys: `~/.ssh/sitekeeper_deploy` for hostctl and `~/.ssh/sitekeeper_admin` for you. Put their public halves in `server/authorized_keys` and `server/authorized_keys.admin`.
3. Pin the server's host keys in `server/known_hosts`.
4. Run `bin/hostctl server bootstrap` and follow the commands it prints. The first run goes in as root and turns root login off at the end.
5. Add a zone: copy `examples/dns/example.com.yaml` to `dns/`, or run `hostctl dns pull <zone>` for one that's already at Hetzner. Then `hostctl dns plan` and `hostctl dns apply`.
6. Add a site with `hostctl site add <domain>` (see `examples/sites/`), then `hostctl site install <domain>` and `hostctl deploy <domain> --dir <build>`. Set `live: true` and run `site install` again to put it on its real address.

Run `bin/hostctl help` for every command. From PowerShell, use `bin\hostctl`.

## Layout

```
bin/hostctl            the CLI
lib/                   its code (CommonJS, no build step); tests in test/ (node --test)
dns/                   your zones, one YAML file each
sites/                 your sites, one folder each with site.yaml
server/                server.yaml, bootstrap.sh, the Caddy helper, SSH keys and pinned host keys
nas/                   the Synology certificate script
examples/              a zone and two sites to copy from
```

## Status

This is the tool behind one person's sites, published as-is. It has no releases and no support promises. Read `bootstrap.sh` before running it on a server you care about.

## License

[MIT](LICENSE)
