<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg">
  <img src="docs/banner-light.svg" alt="sitekeeper: Hosting you can rebuild from git. DNS zones as YAML, one hardened Hetzner server running Caddy, and static sites deployed in atomic releases. All through hostctl." width="100%">
</picture>

Every change goes through one command-line tool, `hostctl`, so the repository always describes the whole platform. It's written to be operated by a coding agent such as Claude Code, with a person approving anything risky. It works just as well by hand.

**[Website](https://sitekeeper.thomassidor.com)** · **[Set one up](#set-one-up)** · **[The commands](#the-commands)** · **[`CLAUDE.md`](CLAUDE.md)**

```console
$ hostctl deploy example.com --dir dist
example.com: 17 files locally; live release 2026-12-13T19-57-17Z
  5 to upload, 0 to remove, 12 unchanged
  Live: release 2026-12-13T20-02-20Z
  Removed old releases: 2026-12-10T19-55-01Z
```

## What it does

<table>
<tr>
<td width="50%" valign="top">

### DNS as YAML

One file per zone in `dns/`. `dns plan` diffs it against Hetzner's DNS API, `dns apply` pushes it. Mail records (MX, SPF, DKIM, DMARC) need an explicit `--mail`. `dns verify` compares the old and new nameservers' authoritative answers before you switch a domain over.

</td>
<td width="50%" valign="top">

### A server from a script

`server/bootstrap.sh` brings a fresh Ubuntu server into shape: keys-only SSH, root login off, a restricted `deploy` user, your own user (`admin` unless you name it) with its own key and a sudo password, unattended upgrades with automatic reboots (Caddy included), ufw and a tightened Caddy. `hostctl server plan|apply` keeps the Hetzner side (name, backups, delete protection, Cloud Firewall) in line with `server/server.yaml`.

</td>
</tr>
<tr>
<td valign="top">

### Deploys without rsync

sha256 manifests decide what changed. Only those files go up, with `tar` over `ssh`, into a hardlinked release. Every file is checked on the server, then a `current` symlink switches atomically. Three releases are kept, and `hostctl rollback` switches back. Works from Windows as well as Linux.

</td>
<td valign="top">

### Preview first

A site with `live: false` is served only on the server's `127.0.0.1:8080`, next to the live site of the same name. `site check --compare live` compares the two before you switch.

</td>
</tr>
<tr>
<td valign="top">

### A constrained Caddy

A site is static, an app, or a domain that only redirects, with aliases, cache rules, headers and 301s for old paths, all in `sites/<domain>/site.yaml`. Caddy configs are generated from it and installed by `sitekeeper-caddy`, a root helper that accepts only files shaped the way hostctl writes them, then validates and reloads. Caddy's admin API is a Unix socket only Caddy can use.

</td>
<td valign="top">

### One health check

`hostctl health` looks at every site and certificate, domain expiry and delegation, DNS drift, pending updates and reboots, services, stray symlinks and backups. Exit code 1 if anything is off. It can check a Synology NAS too.

</td>
</tr>
</table>

Apps: small containers (one image, a port on 127.0.0.1, its data folder, read-only, no capabilities) that Caddy proxies to, deployed by tag with a health check and a way back, their SQLite databases backed up nightly. `hostctl app deploy|rollback|status|logs|backup|secret`. A static site with `analytics: true` proxies `/_tk/` to a [tallykeeper](https://github.com/thomassidor/tallykeeper) app on the same server, left out of the access log.

Extras: `hostctl nordicway export` takes a read-only export of a cPanel account and `dns import` turns its zones into YAML, for moving off shared hosting. `nas/install-acme.sh` gives a Synology NAS a Let's Encrypt certificate through Hetzner DNS, so port 80 can stay closed at home.

## A zone is a file

Records live next to the code that pushes them, with comments that say why they're there. A change is a diff you can read before it reaches the nameservers.

```yaml
# dns/example.com.yaml
zone: example.com
project: sites
ttl: 3600
records:
  # Docs, on the same server.
  - name: docs
    type: CNAME
    values: [example.com.]
  - name: "@"
    type: MX
    values: ["10 mail.example.net."]
```

```console
$ hostctl dns plan example.com
example.com: 1 change(s)
  + docs CNAME ttl=zone ["example.com."]
$ hostctl dns apply example.com --yes
example.com: 1 change(s)
  + docs CNAME ttl=zone ["example.com."]
  done + docs CNAME ttl=zone ["example.com."]
```

## Made for an agent, with a person in charge

[`CLAUDE.md`](CLAUDE.md) is the agent's operating manual: how the platform is built, and the rules for changing it.

- 🟠 **Everything through hostctl.** No changes by hand on the server, in DNS or in Caddy. If the tool can't do something, it's extended in the repo first.
- 🟠 **Plan before apply.** DNS changes are shown as a plan, and mail records are applied only after an explicit approval.
- 🟠 **A short leash for the deploy user.** Its key is `restrict`ed (no tunnels or forwarding), and it may sudo only `systemctl reload caddy` and the Caddy and app helpers. Host keys are pinned in the repo.
- 🟠 **The person keeps the keys.** Logins, payments, API tokens and running the bootstrap as root are theirs. The agent says exactly what to do, then checks the result.
- 🟠 **Root only with the person's approval.** Optionally, the agent can start the bootstrap itself, but it runs only after the person approves it in Duo Mobile, in a push that shows the same fingerprint the agent shows.

## The commands

Node.js 20 or later, one dependency (`yaml`), no build step, plus `ssh` and `tar`. Windows (PowerShell or Git Bash) and Linux both work.

| Command | What it does |
|---|---|
| `hostctl dns plan\|apply\|verify [zone]` | Diff a zone file against Hetzner, push it, or compare old and new nameservers before switching a domain over. |
| `hostctl server plan\|apply\|bootstrap` | Keep backups, protection and the Cloud Firewall in line with `server.yaml`; print the commands that (re)run the bootstrap as root, or, optionally, run it once you approve it in Duo Mobile. |
| `hostctl site add\|install\|check <domain>` | Write a `site.yaml`, put its Caddy config on the server, fetch what the server answers. |
| `hostctl deploy <domain> --dir <build>` | Upload the changed files as a new release, check every one, switch to it. Three releases are kept. |
| `hostctl rollback <domain>` | Switch back to the release before. |
| `hostctl app deploy\|rollback\|status\|logs\|backup <app>` | Start an app's image at a tag and wait until it's healthy, or go back to the tag before. `app secret` sets a secret on the server only. |
| `hostctl check` | Check the whole configuration locally: server, zones, sites and apps. |
| `hostctl health [--quiet]` | Is everything all right? Read-only, and quiet unless something isn't. |

Run `bin/hostctl help` for every command. From PowerShell, use `bin\hostctl`.

## Set one up

You need a Hetzner Cloud account with one API token per project (keeping a home domain in its own project limits what its token can touch), and an Ubuntu server at Hetzner. It was developed on Ubuntu 26.04.

**1 · Clone and check**

```
npm install
npm test
cp .env.example .env               # add your Hetzner token(s)
bin/hostctl doctor                 # checks the tokens and lists your zones and servers
```

**2 · Describe the server.** Fill in `server/server.yaml` with your server's id, name, addresses and project. Make two SSH keys, `~/.ssh/sitekeeper_deploy` for hostctl and `~/.ssh/sitekeeper_admin` for you, and put their public halves in `server/authorized_keys` and `server/authorized_keys.admin`. Pin the server's host keys in `server/known_hosts`.

**3 · Bootstrap it.** Run `bin/hostctl server bootstrap` and follow the commands it prints. The first run goes in as root and turns root login off at the end.

**4 · Add zones and sites.** Copy `examples/dns/example.com.yaml` to `dns/`, or run `hostctl dns pull <zone>` for one that's already at Hetzner, then `dns plan` and `dns apply`. Add a site with `hostctl site add <domain>` (see `examples/sites/`), then `site install` and `deploy`. Set `live: true` and run `site install` again to put it on its real address. Run `hostctl check` after any change. For an app, copy `examples/server/apps/tallykeeper` to `server/apps/<name>/`, set `app_registry` in `server.yaml`, bootstrap, then `hostctl app deploy <name> --tag <tag>`.

**5 · Optional: keep your configuration in a repo of its own.** So you can follow this repo's improvements without mixing your setup into it: make a repo holding `dns/`, `sites/`, `server/` (`server.yaml`, `authorized_keys*`, `known_hosts`, `apps/`) and `.env`, with this repo as a submodule and the files in `examples/config-repo/` (a `bin/hostctl` that runs this one with your repo as its configuration, a `.gitignore` and a `CLAUDE.md`):

```
git submodule add https://github.com/thomassidor/sitekeeper sitekeeper
(cd sitekeeper && npm ci)
cp -r sitekeeper/examples/config-repo/. .
bin/hostctl doctor
```

Updating is `git submodule update --remote sitekeeper` and a commit. `bootstrap.sh` and the helpers come from the submodule, everything else in `server/` from your repo.

**6 · Optional: let the agent start the bootstrap.** If you'd like an agent to run the bootstrap when you're away from a terminal, it can, behind an approval on your phone through [Duo](https://duo.com) (Duo Free is enough). The agent runs `hostctl server bootstrap --duo`, which sends `server/` to the server and prints a short fingerprint. The server sends a push to Duo Mobile naming the same fingerprint, and runs the bootstrap only if you approve. Denied, unanswered, or Duo unreachable: nothing runs.

- In Duo's Admin Panel, add a user enrolled in Duo Mobile and a "UNIX Application".
- Set `duo_user:` in `server/server.yaml` to that user's name.
- Make a key on the machine the agent runs on (`ssh-keygen -t ed25519 -N '' -f ~/.ssh/sitekeeper_bootstrap`) and put its public half in `server/authorized_keys.bootstrap`.
- Run the bootstrap yourself once (`--run`). It installs Duo Unix from Duo's repository and asks for the application's integration key, secret key and API hostname, which stay on the server.

The `bootstrap` user's key can start this one command and nothing else, and Duo is used for nothing else on the server. Approve only a run you asked for: whoever controls the agent's machine chooses what is sent, and the fingerprint is how you see that it's the run you were shown. Remove `duo_user` and bootstrap again to turn it off.

## Layout

```
bin/hostctl            the CLI
lib/                   its code (CommonJS, no build step); tests in test/ (node --test)
dns/                   your zones, one YAML file each
sites/                 your sites, one folder each with site.yaml
server/                bootstrap.sh and the root helpers (sbin/); server.yaml, SSH keys, pinned host keys, apps/
nas/                   the Synology certificate script
examples/              a zone, sites, server.yaml and an app to copy from (and what the tests use);
                       config-repo/ to start a configuration repo of your own
docs/                  the mark and the README banners
website/               the project's page (sitekeeper.thomassidor.com): plain HTML and CSS
```

## Status

This is the tool behind one person's sites, published as-is. It has no releases and no support promises. Read `bootstrap.sh` before running it on a server you care about.

## License

[MIT](LICENSE)
