<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/banner-dark.svg">
  <img src="docs/banner-light.svg" alt="sitekeeper: Hosting you can rebuild from git. DNS zones as YAML, one hardened Hetzner server running Caddy, and static sites deployed in atomic releases. All through hostctl." width="100%">
</picture>

sitekeeper runs your websites on a server of your own: the domains' DNS, the server itself, static sites and small apps. All of it is described by text files in one folder, kept in git, and one command-line tool, `hostctl`, makes the real thing match them. If the server is ever lost, the same folder sets up a new one.

It's written to be operated by a coding agent such as Claude Code, with a person approving anything risky. It works just as well by hand.

**[Website](https://sitekeeper.thomassidor.com)** · **[Is it for you?](#is-it-for-you)** · **[Set one up](#set-one-up)** · **[Living with it](#living-with-it)** · **[The commands](#the-commands)** · **[The settings](docs/settings.md)** · **[For agents: `CLAUDE.md`](CLAUDE.md)**

```console
$ hostctl deploy example.com --dir dist
example.com: 17 files locally; live release 2026-12-13T19-57-17Z
  5 to upload, 0 to remove, 12 unchanged
  Live: release 2026-12-13T20-02-20Z
  Removed old releases: 2026-12-10T19-55-01Z
```

## Is it for you?

**Yes, if** you have a few sites on domains of your own, static or with small apps, and want to control the server they're on; you like to see a change before it's made; or you want a coding agent to do the work, within limits.

**No, if** you need

- more than one server, or no downtime at all: there is one server, and it restarts at night when an update needs it (your own time zone, 04:30)
- another host than [Hetzner](https://www.hetzner.com/cloud): both the DNS and the server are there
- WordPress, PHP or a big database: an app is one container, and only SQLite databases are backed up
- mailboxes: your email stays with a mail provider, and sitekeeper only keeps its DNS records
- a control panel to click in: it's files and a terminal

sitekeeper is free. You pay Hetzner for the server every month (and 20% more for daily backups, if you want them), and a registrar for your domain.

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

One file per zone in `dns/`. `dns plan` diffs it against Hetzner's DNS API and `dns apply` pushes it. Mail records (MX, SPF, DKIM, DMARC) need an explicit `--mail`.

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

HTTPS certificates come and renew by themselves. A site is static, an app, a domain that only redirects, or the server's status, with aliases, cache rules, headers and 301s for old paths, all in [`sites/<domain>/site.yaml`](docs/settings.md#sitesdomainsiteyaml). A path of a static site can be an app of its own (`apps:`). The Caddy config is generated from it and installed by a root helper that accepts only files shaped the way hostctl writes them.

</td>
<td valign="top">

### Small apps

[One container per app](docs/setup-by-hand.md#apps): an image you publish, a port on 127.0.0.1, its own data folder, read-only, no capabilities, limits on processes and memory, no way to the cloud's metadata service. Deployed by tag with a health check and a way back, SQLite backed up nightly, secrets kept on the server only, under names you list. `analytics: true` on a static site sends `/_tk/` to a [tallykeeper](https://github.com/thomassidor/tallykeeper) app.

</td>
</tr>
<tr>
<td valign="top">

### One health check

`hostctl health` looks at every site and certificate, domain expiry and delegation, DNS drift, pending updates and reboots, services, backups (the server's, and how old each app's newest one is, also the one kept elsewhere), and a Synology NAS if you have one. Exit code 1 if anything is off. Between runs, the server writes its own state (CPU, memory, disk, network, load, services, updates, apps) as JSON every minute, for [a dashboard to poll](docs/status-json.md).

</td>
<td valign="top">

### Moving in

`dns add` writes a domain's zone file, with the records it visibly has now. Before you switch, `dns verify` compares every record in the file on the old nameservers and Hetzner's. `nas/install-acme.sh` [gives a Synology NAS](docs/setup-by-hand.md#a-certificate-for-a-nas) a Let's Encrypt certificate through Hetzner DNS, so port 80 can stay closed at home.

</td>
</tr>
</table>

## A zone is a file

Records live next to the code that pushes them, with comments that say why they're there. A change is a diff you can read before it reaches the nameservers. [The settings](docs/settings.md#dnszoneyaml) has the rules.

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

## Set one up

From nothing to a site on your own domain. One command, `hostctl setup`, takes you through it: it asks for what it needs, does the rest, and can be stopped and run again at any point. Count on an hour, plus the wait for your domain's nameservers.

**You need**

- a computer with Linux or Windows (macOS should work too, but isn't tested), and on it [Node.js](https://nodejs.org) 20 or later, [git](https://git-scm.com) and `ssh` (on Linux and macOS it's there; on Windows 10 and 11 too, unless it was removed)
- an account at [Hetzner](https://console.hetzner.com), and a way to pay: the server costs money every month
- a domain, from any registrar

You don't need to know Linux or DNS. Everything is typed in a terminal: on Windows that's PowerShell, not Git Bash.

### 1. Make a folder for your setup

```
mkdir my-hosting
cd my-hosting
git init
git submodule add https://github.com/thomassidor/sitekeeper
npm ci --prefix sitekeeper
node sitekeeper/bin/hostctl setup
```

`my-hosting` is yours: your domains, sites and server settings go there, with sitekeeper itself in the folder `sitekeeper/`. The last line starts the setup. You see `[1/12]`, `[2/12]` and so on, and it stops at `[3/12]` to ask for a token.

### 2. Answer what it asks

| Step | What you do | Then you see |
|---|---|---|
| **3. Token** | In Hetzner's Console: make a project, then Security → API tokens → Generate API token, with **Read & Write**. Paste it. It isn't shown, and goes only into `.env`, which git leaves out. | `The token works.` |
| **4. Keys** | Choose a passphrase for your own SSH key. hostctl's own key gets none: it can only publish sites and apps. | `Made …/.ssh/sitekeeper_admin` |
| **5. Server** | Order a server: Servers → Add server, **Ubuntu 26.04**, and paste the line it shows under **SSH key**. Press Enter, pick it from the list, and say whether you want daily backups (they cost a fifth of the server's price). | `Wrote server/server.yaml` |
| **6. Host keys** | Say whether the server is the one it says it is. It explains how to check. | `Wrote server/known_hosts` |
| **7. Setting up** | Type your key's passphrase, and a few minutes later choose a sudo password. Keep both in your password manager. | `The server is set up` |
| **8. Firewall and backups** | Read the list and press Enter. | `done + create Cloud Firewall …` |
| **9. Domain** | Give your domain. Paste a token from a second Hetzner project, so the token for DNS can't delete the server, or press Enter to do without. Then read the DNS records and press Enter. Nothing changes for visitors yet. | `created zone …` |
| **10. Site** | Give the folder with your site (it has an `index.html`), or press Enter for a first page. | `Live: release …` |

### 3. Point your domain at it

Setup shows three nameservers. Log in where you bought the domain, and put them in place of the ones that are there.

> [!IMPORTANT]
> **Is the domain in use already, for a website or mail?** Then every record it has must be in `dns/<domain>.yaml` before you switch, or it stops working. Setup copies the ones it can see from outside, but nobody can see them all: compare the file with the list at the company that runs the domain's DNS now, add what's missing, and run setup again. `bin/hostctl dns verify <domain>` then compares the file on the old and the new nameservers.

### 4. Go live

The switch takes from a few minutes to a day or two. After that, in your folder:

```
bin/hostctl setup
```

(`bin\hostctl setup` on Windows, here and below.) It sees that the domain has arrived, gets a certificate, and ends with `All set up: https://<your domain>/`. If it's too early, it shows the nameservers again.

### When something goes wrong

Fix what the message says and run setup again: it starts from how things are, and leaves what's done alone. `bin/hostctl setup --check` only looks, and says what is done and what comes next.

| It says | What to do |
|---|---|
| `npm.ps1 cannot be loaded` (Windows) | Write `npm.cmd` instead of `npm`. |
| `No terminal here to ask questions in` (Windows) | Use PowerShell, not Git Bash. |
| `this token can only read` | Make another token, with Read & Write. A token's permission can't be changed. |
| `Still no server in this project` | The server is in another project than the token. Make a token in the server's project, or the server in the token's. |
| `doesn't answer ssh` | A new server needs a minute. Is it running in the Console? |
| `Permission denied` in step 7 | The server was ordered without the key. Delete it (it's empty), and order one with the key setup shows. To have setup ask again, copy `sitekeeper/server/server.yaml` over `server/server.yaml` and `sitekeeper/server/known_hosts` over `server/known_hosts`. |
| `bootstrap ended with exit …` | The lines above it say why. It's safe to repeat. |
| `goes to …, not (only) to your server` | The new DNS isn't seen everywhere yet, or a record still has the old address. Wait, then try again. |
| Your browser can't find a new address, but others can | Your router or computer still remembers that it didn't exist. That passes, often within the hour; a phone off the wifi shows it at once. |
| `doesn't answer properly yet` | Caddy has no certificate yet, and keeps trying. Look again in ten minutes. |

Anything else: `bin/hostctl health` looks at every part and names what's off.

## Living with it

**Change your site.** `bin/hostctl deploy <domain> --dir <folder>` uploads what changed. `bin/hostctl rollback <domain>` goes back to the version before.

**Another site.** For a new domain, `bin/hostctl dns add <domain>`, then `dns plan`, `dns apply <domain> --yes` (`--mail` too if it has mail records) and the nameservers. Then `site add`, `deploy`, `site install` and, once the DNS is there, `site live`. For a subdomain, add a CNAME to the zone file you have, and take the `www` alias out of its `site.yaml`. For a domain that only sends visitors to another, use [`type: redirect`](docs/settings.md#sitesdomainsiteyaml).

**Look after it.** `bin/hostctl health --quiet` prints only what's wrong. Run it once a week, or have a scheduled task or your agent do it: it ends with exit code 1 if there is something. And turn on two-factor login where someone could take it all over: at Hetzner, at your registrar, at your mail provider, and where your repositories are.

**Keep your folder safe.** `git add -A`, `git commit -m "My setup"`, and push it to a **private** repository. `.env` and your SSH keys aren't in it: keep the token and a copy of `~/.ssh/sitekeeper_*` in your password manager or another safe place.

**A token that can do less.** With your domains in a project of their own, the server's token only needs to write when `server apply` does. Make a read-only one in the server's project, put it in `.env` as `HETZNER_TOKEN_SITES`, and delete the old one in the Console. `bin/hostctl doctor` shows what each token can do.

**From another computer.** Clone your repository with `git clone --recurse-submodules`, run `npm ci --prefix sitekeeper`, and copy `.env` and the `~/.ssh/sitekeeper_*` files there. `bin/hostctl setup --check` says whether anything is missing.

**Update.** The server updates itself every night. For sitekeeper: `git submodule update --remote sitekeeper`, `npm ci --prefix sitekeeper`, `bin/hostctl check`, then commit. If `sitekeeper/server/` changed, run `bin/hostctl server bootstrap --run` as well (`git -C sitekeeper log --oneline -5 -- server` shows its latest changes). When in doubt, run it: it's safe to repeat.

**Back up.** Hetzner keeps seven daily images of the server if you said yes to that. Your folder describes everything but the sites' files (keep their source) and the apps' data, which is backed up every night on the server itself. A NAS or another machine of yours can [fetch those backups every night](docs/setup-by-hand.md#copies-outside-the-server), so they survive losing the server or your Hetzner account.

**Restore.** One bad deploy: `rollback`. An app's database: `bin/hostctl app restore <app> --backup <name>`, with `--tag <old tag>` to go back to an older version of the app at the same time. The whole server: in the Console, open the server, then Backups, and restore an image; its address stays. If the server is gone for good, [rebuild it from your folder](docs/setup-by-hand.md#a-new-server-in-place-of-the-old-one).

**An app.** A small service in a container, next to your sites: [how to add one](docs/setup-by-hand.md#apps).

**More:** [every setting](docs/settings.md) · [every step as a command of its own](docs/setup-by-hand.md) · [the server's status as JSON](docs/status-json.md) · [a certificate for a NAS](docs/setup-by-hand.md#a-certificate-for-a-nas) · [letting an agent start the bootstrap](docs/setup-by-hand.md#let-an-agent-start-the-bootstrap) · `bin/hostctl help`

## The commands

Node.js 20 or later, one dependency (`yaml`), no build step, plus `ssh` and `tar`. It's tested on Linux and Windows; macOS should work the same, but isn't tested. On Windows, use PowerShell: Git Bash does for everything but `setup`, `server trust` and running the bootstrap. In your folder a command is `bin/hostctl …`, and `bin\hostctl …` in PowerShell.

| Command | What it does |
|---|---|
| `hostctl setup [--check]` | From nothing to a first site that is live, step by step. Goes on where it was when run again; `--check` only says what is done and what comes next. |
| `hostctl check` | Check the whole configuration locally: server, zones, sites and apps, and whether any of them clash (a port, a uid, a site name, a CNAME). |
| `hostctl health [--quiet]` | Is everything all right? Changes nothing. `--quiet` prints only what isn't. |
| `hostctl doctor` | Check the API tokens in `.env`: does each work, and can it write? |
| **DNS** | |
| `hostctl dns add\|pull <domain>` | Write a zone file: for a domain from outside, or for a zone that is at Hetzner already. |
| `hostctl dns plan\|apply [zone]` | Show what differs from Hetzner, and push it. `apply` needs `--yes`, and `--mail` for mail records. |
| `hostctl dns verify [zone]` | Compare old and new nameservers before switching a domain over. |
| `hostctl dns lookup\|delegation`, `hostctl whois` | Look things up: a record, a domain's nameservers at the registry, its registrar and expiry. |
| **Server** | |
| `hostctl server status\|plan\|apply` | Keep the name, backups, protection and Cloud Firewall in line with `server.yaml`. |
| `hostctl server trust` | Pin a new server's host keys. |
| `hostctl server bootstrap` | Set the server up as root: `--first` on a new one, `--run` later, or, optionally, `--duo` once you approve it in Duo Mobile. |
| **Sites** | |
| `hostctl deploy <domain> --dir <build> [--dry-run]` | Upload the changed files as a new release, check every one, switch to it. Three releases are kept. `--dry-run` shows what it would do and changes nothing. |
| `hostctl rollback <domain>` | Switch back to the release before. |
| `hostctl site add\|install\|check\|live <domain>` | Write a `site.yaml`, put its Caddy config on the server, fetch what the server answers, and put the site on its real address once its DNS is right. |
| `hostctl site config\|releases\|remove <domain>` | Show its Caddy config or its releases, or take the site off the server. |
| **Apps** | |
| `hostctl app deploy <app> --tag <tag>` | Start an app's image at a tag and wait until it's healthy, or go back to the tag before. Then remove the app's older images. |
| `hostctl app rollback\|status\|logs\|backup <app>` | Go back to the tag before, look, or back its database up now. |
| `hostctl app restore <app>` | Put a SQLite database you have (`--file`), or one of the app's own backups (`--backup`), in place of the app's, and with `--tag` start an older version on it; or put back its other files from a fetched copy (`--files`). The old ones are kept. |
| `hostctl app secret <app> <KEY>` | Set a secret, on the server only, if the app's `app.yaml` lists its name. |
| `hostctl app login <user>` | Log the server in to your registry, for private images. |
| `hostctl app remove <app>` | Take an app off the server that is no longer in the configuration. Its data stays unless told otherwise. |

`bin/hostctl help` has every command and option. An option a command doesn't have is an error, and nothing is done.

## Made for an agent, with a person in charge

[`CLAUDE.md`](CLAUDE.md) is the agent's operating manual: how the platform is built, and the rules for changing it.

- 🟠 **Everything through hostctl.** No changes by hand on the server, in DNS or in Caddy. If the tool can't do something, it's extended in the repo first.
- 🟠 **Plan before apply.** DNS changes are shown as a plan, and mail records are applied only after an explicit approval.
- 🟠 **A short leash for the deploy user.** Its key is `restrict`ed (no tunnels or forwarding), and it may sudo only `systemctl reload caddy` and the helpers for Caddy, the sites' files and the apps. Host keys are pinned in the repo.
- 🟠 **The person keeps the keys.** Logins, payments, API tokens and running the bootstrap as root are theirs. The agent says exactly what to do, then checks the result.
- 🟠 **Permissions that match.** `setup` writes a `.claude/settings.json` for Claude Code in your folder: it may look without asking, has to ask before it changes DNS, the server, a site or an app, and may not read `.env`.
- 🟠 **Root only with the person's approval.** Optionally, the agent can start the bootstrap itself, but it runs only after the person approves it in Duo Mobile. The push doesn't say which run it is, so approving it trusts the agent's machine.

## The server's status as JSON

Every minute the server writes its own state to a file, which a site with `type: status` serves at a secret address: [how to turn it on, and every field](docs/status-json.md).

## Layout

```
bin/hostctl            the CLI
lib/                   its code (CommonJS, no build step); tests in test/ (node --test)
dns/                   your zones, one YAML file each
sites/                 your sites, one folder each with site.yaml
server/                bootstrap.sh and the root helpers (sbin/); server.yaml, SSH keys, pinned host keys, apps/
nas/                   for a Synology NAS: the certificate script, and the one that fetches the apps' backups
examples/              a zone, sites, server.yaml and an app to copy from (and what the tests use);
                       config-repo/ to start a configuration repo of your own
docs/                  settings.md, setup-by-hand.md, status-json.md, and the README banners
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
