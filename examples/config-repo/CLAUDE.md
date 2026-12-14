# My sitekeeper configuration

This repo is my configuration for sitekeeper: zones (`dns/`), sites (`sites/`), the server (`server/`) and `.env`. The code is the submodule at `sitekeeper/`, and its manual applies in full:

@sitekeeper/CLAUDE.md

- Run hostctl as `bin/hostctl` from here (it uses this repo's configuration).
- Code changes go in `sitekeeper/`, on a branch with a pull request there; once merged, move the submodule here to that commit. Nothing about this setup goes into `sitekeeper/`.
