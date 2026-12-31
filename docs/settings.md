# The settings, file by file

Everything sitekeeper runs is described in a few YAML files in your folder. `hostctl` writes the first version of most of them (`setup`, `dns add`, `site add`); this page says what you can change in them.

| File | What it describes | After a change |
|---|---|---|
| [`server/server.yaml`](#serverserveryaml) | the server | `server plan`, `server apply --yes`, or a bootstrap run (see below) |
| [`dns/<zone>.yaml`](#dnszoneyaml) | a domain's DNS records | `dns plan`, `dns apply <zone> --yes` |
| [`sites/<domain>/site.yaml`](#sitesdomainsiteyaml) | a site | `site install <domain>` |
| [`server/apps/<app>/`](#serverappsapp) | an app | a bootstrap run, then `app deploy <app> --tag <tag>` |
| [`.env`](#env) | the API tokens | `doctor` |

Run `bin/hostctl check` after any change: it reads all of it, locally, and names what is wrong.

## server/server.yaml

| Setting | What it is | Takes effect with |
|---|---|---|
| `name` | The server's name at Hetzner, and its hostname: lower-case letters, digits and hyphens. | `server apply` and bootstrap |
| `id`, `ipv4` | Which server it is. hostctl stops if the server with that id has another address. | |
| `ipv6` | Its IPv6 address, if it has one. | |
| `project` | The Hetzner project it's in. Its token is `HETZNER_TOKEN_<PROJECT>` in `.env`. | |
| `type`, `location` | For you to read. hostctl never rescales or moves a server. | |
| `timezone` | Such as `Europe/London`. Updates run at 03:30 in it, and a reboot they need at 04:30. `UTC` if not set. | bootstrap |
| `admin_user` | Your own user on the server. `admin` if not set. hostctl looks for its key in `~/.ssh/sitekeeper_<admin_user>`. | bootstrap |
| `app_registry` | Where the images of your apps may come from, such as `ghcr.io/you`. For more than one place, a list on one line: `[ghcr.io/you, ghcr.io/thomassidor]` (the second is where tallykeeper's image is). No apps without it. | the next `check`, `app` command or bootstrap |
| `backups` | Hetzner's daily images of the server: 7 kept, for 20% on top of its price. Turning it off deletes the images there are. With `false`, `health` doesn't look for any. | `server apply` |
| `protection` | Hetzner refuses to delete or rebuild the server while this is `true`. | `server apply` |
| `firewall` | Hetzner's Cloud Firewall: its name, and the ports that are open. If another one is attached to the server too, `server plan` and `health` name it, since what each lets in adds up; you detach it in the Hetzner Console. | `server apply` |
| `duo_user` | Optional: [lets an agent start the bootstrap](setup-by-hand.md#let-an-agent-start-the-bootstrap) once this Duo user approves it. | bootstrap |
| `nas_closed_ports` | Optional, with [a NAS at home](setup-by-hand.md#a-certificate-for-a-nas): the ports `health` expects to be closed there to the internet. `[80, 443, 5001]` if not set. Leave out one you opened on purpose; `[]` turns the check off. | the next `health` |

A bootstrap run is `bin/hostctl server bootstrap --run`, in a terminal. It's safe to repeat.

## dns/\<zone\>.yaml

```yaml
zone: example.com
project: dns           # the Hetzner project it's in (its token: HETZNER_TOKEN_DNS)
ttl: 3600              # for every record without a ttl of its own
records:
  - name: "@"          # the domain itself
    type: A
    ttl: 300
    values: ["203.0.113.10"]
  - name: blog         # blog.example.com
    type: CNAME
    values: ["example.com."]        # a full name ends with a dot
  - name: "@"
    type: TXT
    values: ['"v=spf1 -all"']       # text has double quotes of its own
```

- **The file is the whole truth.** `dns apply` deletes a record at Hetzner that isn't in the file. Look at `dns plan` first: it shows every record it would add (`+`), change (`~`) or delete (`-`).
- All values of one name and type go in one entry.
- A name with a CNAME has no other records, and the domain itself (`@`) can't be a CNAME.
- `[MAIL]` in a plan marks what email depends on (MX, SPF, DKIM, DMARC), and NS records. `dns apply` changes those only with `--mail`.
- hostctl leaves alone what others manage: SOA, the domain's own NS records, and the TXT records at `_acme-challenge` that certificate programs write.

### A domain without mail

Anyone can put your domain in the From line of a mail. If it sends and receives none, these three records say so, and mail in its name is refused. In place of any MX and SPF records it has:

```yaml
  - name: "@"
    type: MX
    values: ["0 ."]               # takes no mail
  - name: "@"
    type: TXT
    values: ['"v=spf1 -all"']     # nobody may send for it (its other TXT values go in this list too)
  - name: _dmarc
    type: TXT
    values: ['"v=DMARC1; p=reject; sp=reject; adkim=s; aspf=s"']    # so refuse what claims to be from it
```

They are mail records, so `dns apply` needs `--mail`. Never put them on a domain that has mail: it would stop.

## sites/\<domain\>/site.yaml

`type` says what kind of site it is:

| `type` | What it is | Its own settings |
|---|---|---|
| `static` | Files you upload with `hostctl deploy`. | `spa`, `not_found`, `cache`, `redirects`, `analytics`, `apps` |
| `app` | An [app](#serverappsapp) answers every request. | `app`, `analytics` |
| `redirect` | A domain that only sends visitors to another. | `to`, `redirects` |
| `status` | The server's state as JSON, for a dashboard ([more](status-json.md)). | none |

**For every type**

| Setting | What it does |
|---|---|
| `domain` | The site's name, the same as its folder's. |
| `live` | `false`: a preview, only on the server itself (`site check` looks at it). `true`: on its real address, with a certificate. `site live` changes it once the DNS is right. |
| `aliases` | Other names, such as `[www.example.com]`, that send visitors to the site with a 301. Each needs DNS too. Not for `status`. |
| `headers` | Response headers, `Name: value`. On a `redirect` they go with its https answers, for one such as `Strict-Transport-Security`. The values can't have `"`, `\`, `` ` ``, `{` or `}` in them. `Strict-Transport-Security` can't be undone by taking it out: browsers remember it for its `max-age`. Set it to `max-age=0` instead, and leave that until the old time has passed. |
| `log` | `false`: no access log, for a site with secrets in its addresses. Otherwise requests to a live site are logged on the server and kept for 14 days. A `status` site is never logged. |

**For a static site**

```yaml
domain: example.com
type: static
live: true
aliases: [www.example.com]
spa: false
cache:                 # the first rule that fits counts
  - { paths: ["/assets/*"], value: "public, max-age=31536000, immutable" }
  - { default: true, value: "no-cache" }
redirects:             # pages that moved to another domain: the same path there, with a 301
  - { paths: ["/shop", "/shop/*"], to: https://shop.example.com }
analytics: true
apps:                  # paths of the site that are apps
  - { path: /demo, app: demo, headers: { X-Frame-Options: DENY } }
```

- `spa: true` is for a single-page app with routes of its own: a path without a file gets `/index.html`. Otherwise it gets a 404.
- `not_found: true` shows the site's own `404.html` for a path without a file, still as a 404. Without it, that page is empty. `deploy` then refuses a folder without a `404.html`. Link its styles and pictures from the root (`/style.css`), since it's shown at any path. It doesn't go with `spa`.
- `analytics: true` sends `/_tk/` to an app of yours named [tallykeeper](https://github.com/thomassidor/tallykeeper), and leaves it out of the access log. Your pages load `/_tk/script.js`, so a Content-Security-Policy must allow scripts and connections to `'self'`. On an app's site everything else still goes to the app; the browser sends the app's cookies along when it loads the script, so an app with a sign-in does better to send its page views itself, without them.
- `apps` sends `/demo` and everything under it to the app, with the path unchanged, so the app has to know the path it's under. The site's own headers and cache rules don't apply there.

**What `deploy` takes:** a folder with an `index.html`. `/about` is the file `about/index.html`. Files and folders whose name begins with a dot are left out, except `.well-known`, and so are symlinks. An error has an empty page, but for a 404 with `not_found`.

**An app's site and a redirect**

```yaml
domain: stats.example.com
type: app
app: tallykeeper       # the folder in server/apps/
live: true
```

```yaml
domain: example.net
type: redirect
to: https://example.com        # every path goes to the same path there
aliases: [www.example.net]
live: true
headers:                       # if you want any
  Strict-Transport-Security: "max-age=31536000"
```

## server/apps/\<app\>/

An app is one container, described by two files. [How to add one](setup-by-hand.md#apps) goes through it step by step; the [example](../examples/server/apps/tallykeeper) has both files, with comments.

**`app.yaml`:** each setting on a line of its own, without quotes.

| Setting | What it is |
|---|---|
| `name` | The folder's name: lower-case letters, digits and hyphens. |
| `port` | 4300 to 4399, another for each app. The app is on this port on the server's `127.0.0.1`, where only Caddy asks for it. |
| `uid` | 10000 to 65533, another for each app. The user the container runs as, who owns its data folder. |
| `health` | The path `hostctl health` asks for, such as `/healthz`: it expects a 200 with something in it. `/` if not set. |
| `sqlite` | The file name of its SQLite database in the data folder, ending in `.db`. It's backed up every night. |
| `keep_backups` | How many of those backups to keep, 1 to 99. 14 if not set. Each is the whole database, and a new one is written before the oldest goes, so the disk needs room for one more than this. Keep fewer for a big one. |
| `secrets` | The names `app secret` may set, such as `[API_KEY]`. None if not set. |
| `backup_files` | What else in its data folder can't be made again, such as `[photos, keys.json]`: names of files and folders right in it. They are in the [copies outside the server](setup-by-hand.md#copies-outside-the-server), not in the nightly backups on it. |

**`compose.yaml`:** a Docker Compose file with one service, named after the app. It may hold only this:

| Setting | What it has to be |
|---|---|
| `image` | `<app_registry>/<image>:${TAG}`, with `app_registry` or one from its list. `app deploy` fills in the tag. |
| `restart` | `unless-stopped` or `always` |
| `ports` | `["127.0.0.1:<port>:<port in the container>"]` |
| `user` | `"<uid>:<uid>"` |
| `read_only`, `cap_drop`, `security_opt` | `true`, `[ALL]`, `["no-new-privileges:true"]` |
| `pids_limit`, `mem_limit` | How many processes and how much memory it may use, such as `256` and `512m` |
| `volumes` | Optional: `/srv/apps/<app>/data:<path in the container>`, the only folder it can keep files in |
| `tmpfs` | Optional: folders it may write to that are empty after a restart, such as `[/tmp]` |
| `env_file` | `[secrets.env]` if it has secrets. Leave it out if it has none. |
| `environment` | Optional: plain settings that aren't secret |
| `healthcheck` | Needed if the image has no `HEALTHCHECK` of its own: `app deploy` waits until Docker calls the app healthy |
| `command`, `init`, `stop_grace_period` | Optional, as in Docker Compose. `command` is a list. |

Anything else is refused: whoever controls a compose file controls the server.

## .env

One line for each Hetzner project, `HETZNER_TOKEN_<PROJECT>=<token>`. The project's name is the one in `project:` in `server.yaml` and the zone files. Git leaves the file out. `bin/hostctl doctor` tells whether each token works and whether it can write.
