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

## How it fits together

```mermaid
flowchart LR
  subgraph local["Your machine (Linux or Windows)"]
    repo["git repo<br/>dns/ · sites/ · server/"] --> hostctl
  end
  subgraph srv["One Hetzner server (Ubuntu)"]
    caddy["Caddy (HTTPS)"] --> files["static sites<br/>/srv/sites/…/current"]
    caddy --> apps["apps<br/>containers on 127.0.0.1"]
  end
  hostctl -- "HTTPS: zones, firewall, backups" --> api["Hetzner Cloud API<br/>DNS and server settings"]
  hostctl -- "SSH as deploy: releases,<br/>Caddy configs, app tags" --> srv
  visitors(("visitors")) --> caddy
```

You edit a file in the repo and run `hostctl`, which checks it, shows the plan where there is one (DNS, server settings), and applies it. The server never pulls from git, and nothing on it is changed by hand.

## What it does

<table>
<tr>
<td width="50%" valign="top">

### DNS as YAML

One file per zone in `dns/`. `dns plan` diffs it against Hetzner's DNS API and `dns apply` pushes it. Mail records (MX, SPF, DKIM, DMARC) need an explicit `--mail`. Before you move a domain, `dns verify` compares the old and new nameservers' answers.

</td>
<td width="50%" valign="top">

### A server from a script

`server/bootstrap.sh` brings a fresh Ubuntu server into shape: keys-only SSH, no root login, a restricted `deploy` user, your own user with a sudo password, automatic updates and reboots, a firewall and a tightened Caddy. `hostctl server plan|apply` keeps the Hetzner side (backups, delete protection, Cloud Firewall) in line with `server/server.yaml`.

</td>
</tr>
<tr>
<td valign="top">

### Deploys without rsync

sha256 manifests decide what changed. Only those files go up, with `tar` over `ssh`, into a hardlinked copy of the live release. Every file is checked on the server. Then a root helper moves the release out of the deploy user's reach, refuses it if there's a symlink in it (Caddy would follow one), and switches a `current` symlink atomically. Three releases are kept, and `hostctl rollback` switches back.

</td>
<td valign="top">

### Preview first

A site with `live: false` is served only on the server's `127.0.0.1:8080`, next to the live site of the same name. `site check --compare live` compares the two before you switch.

</td>
</tr>
<tr>
<td valign="top">

### A constrained Caddy

A site is static, an app, or a domain that only redirects, with aliases, cache rules, headers and 301s for old paths, all in `sites/<domain>/site.yaml`. A path of a static site can be an app of its own (`apps:`). The Caddy config is generated from it and installed by a root helper that accepts only files shaped the way hostctl writes them.

</td>
<td valign="top">

### Small apps

One container per app: an image you publish, a port on 127.0.0.1, its own data folder, read-only, no capabilities, limits on processes and memory, no way to the cloud's metadata service. Deployed by tag with a health check and a way back, SQLite backed up nightly, secrets kept on the server only, under names you list. `analytics: true` on a static site sends `/_tk/` to a [tallykeeper](https://github.com/thomassidor/tallykeeper) app.

</td>
</tr>
<tr>
<td valign="top">

### One health check

`hostctl health` looks at every site and certificate, domain expiry and delegation, DNS drift, pending updates and reboots, services, backups (the server's, and how old each app's newest one is), and a Synology NAS if you have one. Exit code 1 if anything is off. Between runs, the server writes its own state (CPU, memory, disk, network, load, services, updates, apps) as JSON every minute, for a dashboard to poll from a site with `type: status`.

</td>
<td valign="top">

### Moving in

Write your zones as YAML, and `dns verify` compares every record in them on your old nameservers and Hetzner's before you switch. `nas/install-acme.sh` gives a Synology NAS a Let's Encrypt certificate through Hetzner DNS, so port 80 can stay closed at home.

</td>
</tr>
</table>

## A zone is a file

Records live next to the code that pushes them, with comments that say why they're there. A change is a diff you can read before it reaches the nameservers.

```yaml
# dns/example.com.yaml
zone: example.com
project: dns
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

## The server's status as JSON

Every minute, `sitekeeper-status` (a root timer that bootstrap sets up) writes the server's state to one file. A site with `type: status` serves it only at `https://<domain>/<token>.json`. The token is made on the server and stays there: `sudo sitekeeper-status path` shows the path. `/` answers 403 and every other path 404, nothing is logged, and the file is never cached. Copy `examples/sites/status.example.com` to start, and add `Access-Control-Allow-Origin: "*"` to its headers if a page on another origin fetches it.

A number the server couldn't read is `null`. Rates are averages over the minute since the previous run, so they're `null` on the first run after a boot.

| Field | What it is |
|---|---|
| `server`, `time`, `unix` | The server's name and when the file was written (ISO 8601 UTC, and Unix seconds). If `time` is more than a few minutes old, or nothing answers, treat the server as down. |
| `level` | `ok`, `warn` (look at it, or it couldn't be checked) or `fail` (broken or about to be), with the same limits as `hostctl health`'s server checks. |
| `problems` | `[{level, text}]`: what made the level, in words. Empty when it's `ok`. |
| `uptime`, `load`, `cpus` | Seconds since boot; the 1, 5 and 15 minute load averages; the number of CPUs. |
| `cpu` | `usage_percent`, `iowait_percent` (waiting on the disk) and `steal_percent` (taken by other guests on the host). |
| `memory` | `total_mb`, `used_mb`, `free_percent` (available memory), `swap_total_mb`, `swap_used_mb`. |
| `disk` | The root file system: `total_gb`, `used_percent`, `inodes_used_percent`. |
| `disk_io` | `read_bytes_per_s`, `write_bytes_per_s` on the root disk. |
| `network` | `interface` (the default route's), `rx_bytes_per_s`, `tx_bytes_per_s`, and `rx_total_bytes`, `tx_total_bytes` since boot. |
| `processes`, `tcp_connections` | How many processes are running, and how many TCP connections are established. |
| `system` | `os`, `kernel`, and `booted` (Unix seconds). |
| `updates` | `waiting` and `security`: packages waiting to be upgraded. `last_success`: when unattended upgrades last succeeded (Unix seconds). |
| `reboot_pending_since`, `clock_synced` | When a reboot became needed (Unix seconds, or `null` if none is; it happens at 04:30), and whether the clock is synchronized. |
| `services`, `failed_units` | The state of each service sitekeeper needs (`active` when fine), and any systemd unit that failed. |
| `apps` | Per app: `state` (`healthy`, `starting`, `unhealthy`, `exited`, `missing` or `not-deployed`), `cpu_percent` and `memory_mb`. |

## Made for an agent, with a person in charge

[`CLAUDE.md`](CLAUDE.md) is the agent's operating manual: how the platform is built, and the rules for changing it.

- 🟠 **Everything through hostctl.** No changes by hand on the server, in DNS or in Caddy. If the tool can't do something, it's extended in the repo first.
- 🟠 **Plan before apply.** DNS changes are shown as a plan, and mail records are applied only after an explicit approval.
- 🟠 **A short leash for the deploy user.** Its key is `restrict`ed (no tunnels or forwarding), and it may sudo only `systemctl reload caddy` and the helpers for Caddy, the sites' files and the apps. Host keys are pinned in the repo.
- 🟠 **The person keeps the keys.** Logins, payments, API tokens and running the bootstrap as root are theirs. The agent says exactly what to do, then checks the result.
- 🟠 **Root only with the person's approval.** Optionally, the agent can start the bootstrap itself, but it runs only after the person approves it in Duo Mobile. The push doesn't say which run it is, so approving it trusts the agent's machine.

## The commands

Node.js 20 or later, one dependency (`yaml`), no build step, plus `ssh` and `tar`. Windows (PowerShell or Git Bash) and Linux both work.

| Command | What it does |
|---|---|
| `hostctl dns plan\|apply\|verify [zone]` | Diff a zone file against Hetzner, push it, or compare old and new nameservers before switching a domain over. |
| `hostctl server plan\|apply\|bootstrap` | Keep backups, protection and the Cloud Firewall in line with `server.yaml`; print the commands that (re)run the bootstrap as root, or, optionally, run it once you approve it in Duo Mobile. |
| `hostctl site add\|install\|check <domain>` | Write a `site.yaml`, put its Caddy config on the server, fetch what the server answers. |
| `hostctl deploy <domain> --dir <build> [--dry-run]` | Upload the changed files as a new release, check every one, switch to it. Three releases are kept. `--dry-run` shows what it would do and changes nothing. |
| `hostctl rollback <domain>` | Switch back to the release before. |
| `hostctl app deploy\|rollback\|status\|logs\|backup <app>` | Start an app's image at a tag and wait until it's healthy, or go back to the tag before. A deploy removes the app's older images. `app secret` sets a secret on the server only, if the app's `app.yaml` lists its name. `app restore` puts a SQLite database you have, or one of the app's own backups, in place of the app's. `app remove` takes an app off the server that is no longer in the configuration, and keeps its data unless told otherwise. |
| `hostctl check` | Check the whole configuration locally: server, zones, sites and apps, and whether any of them clash (a port, a uid, a site name, a CNAME). |
| `hostctl health [--quiet]` | Is everything all right? Read-only, and quiet unless something isn't. |

Run `bin/hostctl help` for every command. An option a command doesn't have is an error, and nothing is done. From PowerShell, use `bin\hostctl`.

## Set one up

You need a Hetzner Cloud account, one API token per Hetzner project, and an Ubuntu server there (tested on Ubuntu 26.04). A token reaches everything in its project, so keep your zones in another project than the server: then the token that changes DNS can't delete the server, and the server's own token can be read-only until you run `server apply`. A domain whose token lives somewhere less trusted, such as a NAS at home, belongs in a project of its own.

### 1. Clone and check

```
npm install
npm test
cp .env.example .env     # add your Hetzner token(s)
bin/hostctl doctor       # checks the tokens, lists your zones and servers
```

### 2. Describe the server

- Fill in `server/server.yaml`: the server's id, name, addresses and project (see `examples/server/server.yaml`).
- Make two SSH keys: `~/.ssh/sitekeeper_deploy` for hostctl and one for yourself. Put their public halves in `server/authorized_keys` and `server/authorized_keys.admin`.
- Pin the server's host keys in `server/known_hosts`.

### 3. Bootstrap it

Run `bin/hostctl server bootstrap` and follow the commands it prints. The first run logs in as root and turns root login off at the end. Later runs use `--run`, as your own user.

### 4. Add zones and sites

```
cp examples/dns/example.com.yaml dns/    # or: hostctl dns pull <zone>
bin/hostctl dns plan
bin/hostctl dns apply <zone>

bin/hostctl site add <domain>            # writes sites/<domain>/site.yaml, live: false
bin/hostctl site install <domain>
bin/hostctl deploy <domain> --dir dist   # then set live: true and site install again
```

Run `bin/hostctl check` after any change. For the server's status as JSON, copy `examples/sites/status.example.com` (see [The server's status as JSON](#the-servers-status-as-json)). For an app, copy `examples/server/apps/tallykeeper` to `server/apps/<name>/`, set `app_registry` in `server.yaml`, bootstrap, then `hostctl app deploy <name> --tag <tag>`. The server pulls images without a login. For a private image, make a token that can only read packages (at GitHub: a classic personal access token with just `read:packages`) and give it to the server once: `hostctl app login <user>`, with the token on stdin. It's kept in root's Docker config there (mode 600) and only pulls use it.

### 5. Optional: your configuration in a repo of its own

This lets you follow sitekeeper's improvements without mixing your setup into it. Your repo holds `dns/`, `sites/`, `server/` and `.env`, with sitekeeper as a submodule:

```
git submodule add https://github.com/thomassidor/sitekeeper sitekeeper
(cd sitekeeper && npm ci)
cp -r sitekeeper/examples/config-repo/. .   # bin/hostctl, .gitignore, CLAUDE.md
bin/hostctl doctor
```

To update: `git submodule update --remote sitekeeper`, then commit. `bootstrap.sh` and its helpers come from the submodule; everything else in `server/` comes from your repo.

### 6. Optional: let the agent start the bootstrap

An agent can run the bootstrap while you're away from a terminal, but only after you approve it on your phone with [Duo](https://duo.com) (Duo Free is enough).

```mermaid
sequenceDiagram
  participant A as Agent
  participant S as Server
  participant P as Your phone (Duo Mobile)
  A->>S: hostctl server bootstrap --duo (sends server/)
  S-->>A: run 1a2b…: waiting for approval
  S->>P: push "Are you logging in to UNIX Application?"
  P-->>S: approve
  S->>S: run bootstrap.sh as root
```

Denied, unanswered, or Duo unreachable: nothing runs. To set it up:

- In Duo's Admin Panel, add a user enrolled in Duo Mobile and a "UNIX Application".
- Set `duo_user:` in `server/server.yaml` to that user's name.
- On the agent's machine, make a key (`ssh-keygen -t ed25519 -N '' -f ~/.ssh/sitekeeper_bootstrap`) and put its public half in `server/authorized_keys.bootstrap`.
- Run the bootstrap yourself once (`--run`). It installs Duo Unix and asks for the application's keys and API hostname, which stay on the server.

The `bootstrap` key can start this one command and nothing else, and only one run can wait for approval at a time. The push doesn't say which run it is (Duo Mobile shows only the application, time and user), so approving one trusts whoever controls the agent's machine, which chooses what is sent. Approve only a run you just asked for, and deny any push you didn't expect: someone else has the key. The run's fingerprint (the start of the bundle's sha256) is printed and logged on the server (`/var/log/sitekeeper-bootstrap.log`) to tell runs apart afterwards. To turn it off, remove `duo_user` and bootstrap again.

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
docs/                  the README banners
website/               the project's page (sitekeeper.thomassidor.com): plain HTML and CSS;
                       related/ has the pictures of its Works well with cards (also in this README)
```

## Related projects

By the same maker, and made to work together.

<table>
<tr>
<td width="96"><a href="https://tallykeeper.thomassidor.com/"><img src="website/related/tallykeeper.svg" width="80" alt="tallykeeper"></a></td>
<td><a href="https://tallykeeper.thomassidor.com/"><b>tallykeeper</b></a>: Web analytics you host yourself, privacy- and GDPR-first: page views, referrers, goals and funnels, without cookies or personal data, so no consent banner.<br><i>Set analytics: true on a site, and sitekeeper sends /_tk/ to a tallykeeper app on the same server: visitor stats with no third party.</i></td>
</tr>
<tr>
<td width="96"><a href="https://buildbox.thomassidor.com/"><img src="website/related/buildbox.svg" width="80" alt="buildbox"></a></td>
<td><a href="https://buildbox.thomassidor.com/"><b>buildbox</b></a>: Claude Code, at home, while you're away: a Synology NAS container that keeps Remote Control running for every repo.<br><i>From a buildbox on your NAS, a Claude Code session on your phone can run hostctl and deploy a site.</i></td>
</tr>
</table>

## Status

This is the tool behind one person's sites, published as-is. It has no releases and no support promises. Read `bootstrap.sh` before running it on a server you care about.

## License

[MIT](LICENSE)
