# My hosting

My setup for [sitekeeper](https://github.com/thomassidor/sitekeeper): the domains, the sites and the server they're on. The code is the submodule at `sitekeeper/`; this repository holds only the configuration. Keep it private.

- `dns/`: a file for each domain, with all of its DNS records
- `sites/`: a folder for each site, with its `site.yaml`
- `server/`: the server (`server.yaml`), who may log in (`authorized_keys*`), its pinned host keys (`known_hosts`) and the apps (`apps/`)
- `.env`: the Hetzner API tokens. Not in git
- `CLAUDE.md` and `.claude/settings.json`: what a coding agent reads first, and what it may do without asking
- `sitekeeper/`: the code. [Every setting](sitekeeper/docs/settings.md) in the files above, and [how to do things](sitekeeper/docs/setup-by-hand.md)

## On another computer

```
git submodule update --init
npm ci --prefix sitekeeper
bin/hostctl setup --check
```

`.env` and the keys (`~/.ssh/sitekeeper_*`) aren't here: copy them from where you keep them safe. On Windows, write `bin\hostctl` in PowerShell.

## To change something

1. Change its file.
2. `bin/hostctl check` reads all of it and says what's wrong.
3. Run the command that puts it live: the table at the top of [the settings](sitekeeper/docs/settings.md) has it.
4. `bin/hostctl health` says whether everything is all right.
5. Commit.
