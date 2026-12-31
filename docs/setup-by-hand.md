# Setting up by hand

[`hostctl setup`](../README.md#set-one-up) takes you from nothing to a first site. Here is the same as separate commands, plus what it doesn't ask about. What can go in each file is in [the settings](settings.md). Commands run in your own folder, which has sitekeeper in `sitekeeper/`.

## The steps

What `hostctl setup` does, in its order. You can do some of these yourself and leave the rest to it: it takes what it finds.

1. **The folder.** Copy the files a configuration needs:
   ```
   cp -r sitekeeper/examples/config-repo/. .
   mkdir -p dns sites server
   cp sitekeeper/server/server.yaml sitekeeper/server/authorized_keys* sitekeeper/server/known_hosts server/
   ```
2. **The token.** A line `HETZNER_TOKEN_SITES=<token>` in `.env`, readable only by you (`chmod 600 .env`). `SITES` is the project's name in `server.yaml` and the zone files (`project: sites`); each Hetzner project has a token of its own. A token reaches everything in its project, so keep your zones in another project than the server (`project: dns`, `HETZNER_TOKEN_DNS`): then the token that changes DNS can't delete the server. `bin/hostctl doctor` checks them, and lists your zones and servers.
3. **The keys.**
   ```
   ssh-keygen -t ed25519 -N '' -f ~/.ssh/sitekeeper_deploy    # hostctl's
   ssh-keygen -t ed25519 -f ~/.ssh/sitekeeper_admin           # yours, with a passphrase
   ```
   Add `sitekeeper_deploy.pub` to `server/authorized_keys`, and `sitekeeper_admin.pub` to `server/authorized_keys.admin`. (Yours is named after `admin_user`. If you give hostctl's a passphrase, ssh-agent has to hold it.)
4. **The server.** Order it with `sitekeeper_admin.pub` as its SSH key, and fill in `server/server.yaml` from what `bin/hostctl doctor` lists: name, id, type, location and addresses. The other settings are explained in the file, and in [the settings](settings.md).
5. **Its host keys.** `bin/hostctl server trust` shows them and pins them in `server/known_hosts`.
6. **Bootstrap.** `bin/hostctl server bootstrap --first` sets the server up as root, asks for a sudo password for your own user and turns root's login off. Every later time it's `--run`. `bin/hostctl server bootstrap` prints the same as `scp` and `ssh` commands.
7. **Firewall, protection and backups.** `bin/hostctl server plan`, then `bin/hostctl server apply --yes`.
8. **DNS.** `bin/hostctl dns add <domain> --project dns`, or `dns pull <zone> --project dns` for a zone that is at Hetzner already. Then `dns plan <domain>` and `dns apply <domain> --yes`, with `--mail` if it has mail records. Without `--yes` nothing is sent.
9. **The site.**
   ```
   bin/hostctl site add <domain>                  # writes sites/<domain>/site.yaml
   bin/hostctl deploy <domain> --dir <folder>
   bin/hostctl site install <domain>              # a preview, only on the server itself
   bin/hostctl site check <domain>
   ```
10. **Nameservers.** `bin/hostctl dns verify <domain>` if the domain is in use, then switch at the registrar. `bin/hostctl dns delegation <domain>` shows what the registry has.
11. **Live.** `bin/hostctl site live <domain>` checks that the DNS points at the server, writes `live: true` and waits for https to answer.

`bin/hostctl check` validates the whole configuration locally, and says what isn't filled in. Run it after any change.

## Moving a site that is in use

To have no gap, move in two steps. First switch the nameservers with every record as it is, the old server's address included (put it in `dns/<domain>.yaml` in place of your server's), once `dns verify` shows no differences. Meanwhile deploy the site and leave it in preview: `site check <domain> --compare live` compares it with the old one. Then put your server's address in the file, `dns apply`, and `site live` when it has arrived. Going back is one `dns apply`.

A domain whose token lives somewhere less trusted, such as a NAS at home, belongs in a Hetzner project of its own.

## A new server in place of the old one

For when the server is gone and there is no image to restore.

1. Order a new one with your own key (`~/.ssh/sitekeeper_admin.pub`), and put its id, type, location and addresses in `server/server.yaml`. Take the old server's lines out of `server/known_hosts`.
2. `bin/hostctl server trust`, `server bootstrap --first`, `server apply --yes`.
3. Put the new addresses in the files in `dns/`, then `dns plan` and `dns apply <zone> --yes`.
4. For each site: `deploy` (unless it's an app or a redirect) and `site install`.
5. For each app: `app secret` for its secrets, `app deploy <app> --tag <tag>`, and `app restore` if you have [a copy of its data](#copies-outside-the-server).

## Apps

An app is one container on your server: an image from a registry of yours, with a folder for its data. Good for a small service with an SQLite database; there is no other database, and only SQLite is backed up every night (for other files, see [copies outside the server](#copies-outside-the-server)).

**The image** has to

- run as any user, not only root, and write nowhere but its data folder and `/tmp`
- have a health check (`HEALTHCHECK` in its Dockerfile, or `healthcheck:` in `compose.yaml`) that passes within two minutes of a start. Without one, `app deploy` gives up on it.

**To add one**

1. Set `app_registry` in `server/server.yaml` to where your images are, such as `ghcr.io/you`. If you also run someone else's, such as tallykeeper, give a list: `[ghcr.io/you, ghcr.io/thomassidor]`.
2. Copy `sitekeeper/examples/server/apps/tallykeeper` to `server/apps/<app>/`, and change both files to your app. [The settings](settings.md#serverappsapp) says what each line is. Then `bin/hostctl check`.
3. Run the bootstrap, which puts the two files on the server: `bin/hostctl server bootstrap --run`.
4. If it has secrets, set each one: `bin/hostctl app secret <app> <KEY>`, and paste the value. It goes to the server only.
5. If the image is private, log the server in to the registry once: `bin/hostctl app login <user>`, and paste a token that can only read packages (at GitHub: a classic personal access token with just `read:packages`). It's kept in root's Docker config there (mode 600), and only pulls use it. If `app_registry` has registries at several hosts, add `--registry <host>`.
6. `bin/hostctl app deploy <app> --tag <tag>` starts it and waits until it's healthy.
7. Give it an address: a CNAME or A record in `dns/`, and `sites/<domain>/site.yaml` with
   ```yaml
   domain: stats.example.com
   type: app
   app: tallykeeper
   live: false
   ```
   Then `site install`, `site check` and `site live`, as for any site.

**A new version** is `app deploy <app> --tag <new tag>`. If more than one person or agent deploys, look at `app status <app>` right before: someone may have put a newer one there. If it doesn't become healthy, the old one is started again. `app rollback <app>` goes back later on.

If a version changes the database so that the old one can't read it, run `app backup <app>` just before the deploy. `app status <app>` lists the backups. The way back is then the backup and the old version in one command:

```
bin/hostctl app restore <app> --backup <name> --tag <old tag>
```

What was written since the backup is not in it. The database from before the restore is kept in the app's backups folder. If the old version doesn't become healthy, that database and the version that ran are put back.

Don't do it in two steps. `app restore` without `--tag` starts the version that ran, which changes the restored database again. `app deploy` of the old version first fails on the new database, and goes back to the new version. It's the same command when the new version changed the database but never became healthy.

**A new secret, or a change in `app.yaml` or `compose.yaml`,** counts from the next `app deploy`, which can be of the same tag. A change in the files, or a new name in `secrets:`, needs a bootstrap run before that.

**To remove one,** take it out of `server/apps/`, and take out or change the site that uses it (`site remove <domain>`). Run the bootstrap, then `app remove <app>`, which shows what it would delete, and again with `--yes`. Its data and backups stay on the server unless you add `--delete-data`.

## Copies outside the server

The apps' nightly backups are on the server, and Hetzner's images are in the same project. A copy somewhere else survives losing either. `nas/fetch-backups.sh` runs on a machine of yours, such as a Synology NAS, and fetches the newest backup of each app every night. The server never gets a way in there: your machine logs in at the server, with a key that can fetch backups and do nothing else. So whoever gets into the server can't touch the copies.

It checks each copy against the server's sum, and keeps the newest 14 and the first of each month for 12 months, or as many as you say. The copies aren't encrypted, so keep them on an encrypted disk, in a folder only you can open.

**To set it up**

1. Does an app keep something next to its database that can't be made again, such as photos? Name it in `backup_files:` in its `app.yaml` ([the settings](settings.md#serverappsapp)).
2. Make a folder for the copies. On a Synology NAS: a shared folder that only you have access to, on an encrypted volume.
3. Copy the script there and run its setup as root, with the folder, the server's address and its `ssh-ed25519` host key. The last two are a line in `server/known_hosts`.
   ```
   ssh <you>@<nas> "cat > fetch-backups.sh" < sitekeeper/nas/fetch-backups.sh
   ssh -t <you>@<nas> sudo sh fetch-backups.sh setup /volume1/<folder> <address> ssh-ed25519 <host key>
   ```
   To keep more or fewer copies, add the number of days and of months at the end, such as `30 6`. Running setup again without them leaves that as it was. With smaller numbers, the next fetch deletes the copies that are too many.
4. Put the public key it prints in `server/authorized_keys.offsite`, and run the bootstrap.
5. Make a daily task that runs the command it prints, as root, some hours after 02:00 in the server's time zone (when the backups are made). In DSM: Control Panel > Task Scheduler > Create > Scheduled Task > User-defined script. Run it once now, and look for a folder with today's date for each app.

From then on `hostctl health` also says how old the newest copy of each app is, and warns when that is over 36 hours. `sudo sh /usr/local/etc/sitekeeper-backups/fetch-backups.sh check` reads every copy again and finds one that was damaged.

To turn it off, empty `server/authorized_keys.offsite` and run the bootstrap.

**To restore from a copy**

1. Copy `<folder>/<app>/<day>/` to the computer you run `hostctl` on. `sha256sum -c SHA256SUMS` in it says whether it's whole.
2. On a new server, set the app up first: `app secret` for each of its secrets, which are in no backup, then `app deploy <app> --tag <tag>`. Take the version that made the copy, or a newer one.
3. `bin/hostctl app restore <app> --file <the .db file>`
4. If there is a `files.tar`: `bin/hostctl app restore <app> --files files.tar`
5. Delete the copy on your computer.

What the app had before is moved into its backups folder on the server, so a wrong choice can be undone. To look at a copy without touching the app, open the `.db` file with `sqlite3`.

## A certificate for a NAS

A NAS at home usually gets its certificate over port 80, which then has to be open to the internet. `nas/install-acme.sh` gets one from Let's Encrypt through DNS instead, so no port has to be open. It's for a Synology NAS with DSM 7, where a daily task then renews it.

1. **A project of its own.** The NAS keeps a token that can change its domain's DNS, so give that domain a Hetzner project with nothing else in it: a stolen token then reaches neither your sites nor the server. Use a domain that is only for home. Make a token there with **Read & Write** for `.env` (`HETZNER_TOKEN_HOME` for a project named `home`), and a second one for the NAS.
2. **The domain's DNS at Hetzner.** `bin/hostctl dns add <domain> --project home` writes its file. Take out the records that point the domain and `www` at your server, then go on as in [steps 8 and 10](#the-steps). If it has a CAA record, that must allow `letsencrypt.org`.
3. **A description for the certificate.** In DSM: Control Panel > Security > Certificate, select the one your services use, and edit its description, for example to the domain's name. The script finds the certificate by it and replaces that one, so each service keeps the certificate it has been given.
4. **Run the script** on the NAS, as root. DSM needs SSH turned on for this (Control Panel > Terminal & SNMP), and a user who is an administrator:
   ```
   ssh <you>@<nas> "cat > install-acme.sh" < sitekeeper/nas/install-acme.sh
   ssh -t <you>@<nas> sudo sh install-acme.sh "<description>" "*.home.example"
   ```
   It asks for the NAS's token, which isn't shown, and waits a few minutes for the DNS. Several names go in the same quotes, with spaces between. `*.home.example` covers every name right under the domain, but not `home.example` itself, and keeps the names of your services out of the public lists of certificates.
5. **Renewal.** Make a daily task that runs the command it prints, as root: Control Panel > Task Scheduler > Create > Scheduled Task > User-defined script. Run it once now: it ends at once, since nothing is due.
6. **Close port 80** in your router, if it was open for the old certificate. Turn SSH off again if you don't use it.

To change the names, run the script again. For a new service, make a reverse proxy entry in DSM (Control Panel > Login Portal > Advanced), give it this certificate, and add its name to your router's own DNS. It needs no public record.

If a name in one of your zones is a CNAME to the NAS's `synology.me` name, `bin/hostctl health` checks its certificate too (from a computer at home), and that ports 80, 443 and 5001 there don't answer the internet. If one of them is open on purpose, say which ports should be closed with `nas_closed_ports` in [`server.yaml`](settings.md#serverserveryaml).

## In sitekeeper's own folder

Your configuration can also live in a clone of sitekeeper itself: `dns/`, `sites/`, `server/` and `.env` have their places there, and `bin/hostctl` works the same. Then updating is a merge, and your setup sits next to public code, so a folder of your own is the better choice.

## Let an agent start the bootstrap

An agent can run the bootstrap while you're away from a terminal, but only after you approve it on your phone with [Duo](https://duo.com).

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

- The server has to be an x86 one: Duo has no packages for Hetzner's Arm servers (CAX).
- In Duo's Admin Panel, add a user enrolled in Duo Mobile and a "UNIX Application". Give the user access to that application: without it Duo refuses each run and sends no push.
- Set `duo_user:` in `server/server.yaml` to that user's name.
- On the agent's machine, make a key (`ssh-keygen -t ed25519 -N '' -f ~/.ssh/sitekeeper_bootstrap`) and put its public half in `server/authorized_keys.bootstrap`.
- Run the bootstrap yourself once (`--run`). It installs Duo Unix and asks for the application's keys and API hostname, which stay on the server.

The `bootstrap` key can start this one command and nothing else, and only one run can wait for approval at a time. The push doesn't say which run it is (Duo Mobile shows only the application, time and user), so approving one trusts whoever controls the agent's machine, which chooses what is sent. Approve only a run you just asked for, and deny any push you didn't expect: someone else has the key. The run's fingerprint (the start of the bundle's sha256) is printed and logged on the server (`/var/log/sitekeeper-bootstrap.log`) to tell runs apart afterwards. To turn it off, remove `duo_user` and bootstrap again.

**No push on your phone?** Open Duo Mobile and refresh it: a push sometimes waits there. If the run says that Duo refused, the user has no access to the application, or isn't enrolled.

**What Duo costs.** A new account starts as a 30-day trial of a paid edition, and becomes [Duo Free](https://duo.com/editions-and-pricing) (up to 10 users) by itself. Duo doesn't say outright that Free covers a push for the UNIX Application, so try a run once the trial has ended, and leave the paid extras, such as Verified Push, off. `--run` works without Duo.
