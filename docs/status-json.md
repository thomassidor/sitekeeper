# The server's status as JSON

For a dashboard, a widget or a monitor: one address to ask, instead of a login on the server.

Every minute, `sitekeeper-status` (a root timer that bootstrap sets up) writes the server's state to one file. A site with `type: status` serves it only at `https://<domain>/<token>.json`. The token is made on the server and stays there: `sudo sitekeeper-status path` shows the path. `/` answers 403 and every other path 404, nothing is logged, and the file is never cached. Copy `sitekeeper/examples/sites/status.example.com` to `sites/<domain>/` to start, and add `Access-Control-Allow-Origin: "*"` to its headers if a page on another origin fetches it.

A number the server couldn't read is `null`. Rates are averages over the minute since the previous run, so they're `null` on the first run after a boot.

| Field | What it is |
|---|---|
| `server`, `time`, `unix` | The server's name and when the file was written (ISO 8601 UTC, and Unix seconds). If `time` is more than a few minutes old, or nothing answers, treat the server as down. |
| `level` | `ok`, `warn` (look at it, or it couldn't be checked) or `fail` (broken or about to be), with the same limits as `hostctl health`'s checks of the server, and each app's state. |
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
