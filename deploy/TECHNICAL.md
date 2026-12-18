# ossdex: technical guide

How ossdex is built, how to run your own copy, and every command and setting. For what ossdex does and
how to use the hosted version, see the [main README](../README.md). For a step-by-step VPS install, see
[deploy/README.md](README.md).

## How it works

There are two programs. They share one SQLite file, `data/ossdex.db`:

| program | what it does |
|---|---|
| `ossdex-collector` | Talks to GitHub. Finds repos, reads READMEs, saves daily star counts and a trending list. **Writes** the database. |
| `ossdex-server` | Serves MCP (`/mcp`), a website and a JSON API (`/api`). **Only reads** the database. Never needs a token, and never calls GitHub or an LLM. |

A third package, `ossdex-core`, holds code both use. All data comes from the official GitHub API. Nothing is scraped from github.com.

```
GitHub API ─► ossdex-collector ─► data/ossdex.db (SQLite, WAL) ─► search chunks (FTS5)
                                      │ read-only
                                      ▼
                         ossdex-server (one process)
                           ├─ /mcp  FastMCP (streamable HTTP)
                           └─ /api  FastAPI ─► web/ (React, served from web/dist)
```

- **Server code:**
  - `repo_query.py`: filters, sorts, detail, growth, discover shelves
  - `search.py`: keyword search
  - `tools.py` and `mcp.py`: the 9 MCP tools (small-model friendly: 4 filters, compact rows, no prompts)
  - `cache.py`
  - `limits.py`: rate limits
  - `db.py`: read-only connections, query timeout
- **MCP resources:** `ossdex://repo/{owner}/{name}` (README excerpt) and `ossdex://status` (database status). Every tool is annotated read-only.
- **Hidden repos:** `repos.enrich_status` is `ok` (visible), `gone`, `filtered` (no longer qualifies) or `below` (under the threshold). The last three are hidden everywhere.
- **Resumable discovery:** discovery progress is saved in the database, so a stopped run picks up where it left off.
- **Concurrent runs:** the server can run while the collector writes. At the end of each run (`finish()`), the collector atomically rebuilds narrow lookup tables (`repo_facts`, `repo_topics`, `repo_signals`) for visible repos and maintains an external-content trigram index (`chunks_cjk_fts`) for CJK/Thai/Korean/Japanese chunks. The server clears and warms its in-memory response cache automatically when new data arrives.

## Run it locally

<p align="center"><img src="../docs/typing.svg" alt="Terminal: run the collector, then the server" width="760"></p>

```sh
uv sync --all-packages
cp .env.example .env            # put your GITHUB_TOKEN in it
(cd web && npm install && npm run build)

uv run --package ossdex-collector ossdex-collector discover --dry-run   # how many repos? (nothing is saved)
uv run --package ossdex-collector ossdex-collector update               # fetch everything (first run is long)
uv run --package ossdex-server ossdex-server serve                      # MCP at http://127.0.0.1:8200/mcp
```

The website is at `http://127.0.0.1:8200` and the JSON API at `/api` (including `/api/discover` for seeded random themed picks).

**GitHub token:** a classic personal access token with **no scopes** is enough, because the data is
public. Put it in `.env` as `GITHUB_TOKEN`. If it is empty, ossdex tries `gh auth token`. The token is
only sent to `api.github.com` and is never printed. Only the collector uses it.

### Which repos are collected?

A repo is kept when it:

- has at least **1,000 stars**
- is **not** a fork, mirror, template or archived repo
- has a **license** GitHub recognises
- has none of the excluded topics: `awesome-list`, `awesome`, `books`, `tutorial`, `interview`

If a repo stops matching later, it is **hidden**, not deleted.

**Star threshold:** set `OSSDEX_MIN_STARS` or pass `--min-stars N`.
- Lowering it adds more repos.
- Raising it hides the repos below it. Lower it again and they come back. `ossdex-collector prune` deletes them for good.
- Try `discover --dry-run --min-stars 500` first to see how many repos you would get.

**No license?** These repos are skipped by default, because code without a license is not really open source. Set
`OSSDEX_REQUIRE_LICENSE=false` to keep them. The UI marks them "no license".

### Star growth needs time

GitHub only reports today's star count. So ossdex saves a snapshot **every day it runs**, and works
out "stars gained in 7 / 30 days" from those snapshots. `trending` and others depend
on this.
- The 7-day numbers fill in after a week, and the 30-day numbers after a month.
- A missed day uses the closest older snapshot.
- Run `ossdex-collector schedule install` so the snapshot is taken daily.

## Connect a local server

Use `http://127.0.0.1:8200/mcp` while `ossdex-server serve` is running. You can also use the public
`https://ossdex.julianlai.space/mcp` in any of these instead.

```sh
claude mcp add --transport http ossdex http://127.0.0.1:8200/mcp     # Claude Code
gemini mcp add --transport http ossdex http://127.0.0.1:8200/mcp     # Gemini CLI
codex mcp add ossdex --url http://127.0.0.1:8200/mcp                 # Codex CLI
```

- **Claude Desktop, shortcut:**
  - Run `uv run --package ossdex-server ossdex-server claude-config --install`, then fully quit Claude (⌘Q) and reopen it.
  - It needs no Node.js. It keeps your other servers and saves a `.bak`.
  - Without `--install` it only prints the entry.
- **Claude Desktop, by hand:**
  - The config file can only start local programs, so bridge with `mcp-remote` (needs Node.js).
  - Merge the entry below into `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows), then restart:
  ```json
  { "mcpServers": { "ossdex": { "command": "npx", "args": ["-y", "mcp-remote", "http://127.0.0.1:8200/mcp"] } } }
  ```
- **Gemini CLI by file:** add this to `~/.gemini/settings.json`:
  ```json
  { "mcpServers": { "ossdex": { "httpUrl": "http://127.0.0.1:8200/mcp" } } }
  ```
- **Antigravity:** open Manage MCP servers → View raw config, then add this to `mcp_config.json`:
  ```json
  { "mcpServers": { "ossdex": { "serverUrl": "http://127.0.0.1:8200/mcp" } } }
  ```
- **MCP only, over stdio** (no website): `ossdex-server mcp`.
- **Test any setup:** run `npx @modelcontextprotocol/inspector`, choose **Streamable HTTP**, and connect to the URL.

## Commands

| command | what it does |
|---|---|
| `ossdex-collector discover [--min-stars N] [--dry-run] [--budget P]` | Search GitHub for matching repos and save them. The run can be resumed. `--budget P` stops after P GraphQL points (GitHub allows 5,000 per hour), so one run never uses your whole quota. |
| `ossdex-collector refresh [--limit N] [--budget P]` | Re-check repos that discovery did not return: deleted, now a fork, archived or renamed. |
| `ossdex-collector trending [--budget P]` | Save the trending lists (daily, weekly, monthly): the biggest measured star gains from our snapshots, plus new repos found with three GitHub searches. |
| `ossdex-collector readmes [--limit N] [--days D]` | Download READMEs, biggest repos first. Refetch ones older than D days (default 30). |
| `ossdex-collector enrich [--offline]` | Tag repos with the Awesome lists they appear in and the arXiv papers they link to. |
| `ossdex-collector index [--full] [--full-rebuild]` | Rebuild the keyword-search index. `--full-rebuild` also rebuilds the lookup tables from scratch instead of only the repos that changed. |
| `ossdex-collector update [--min-stars N] [--budget P] [--full] [--full-rebuild]` | Daily run: recent-repos search + light ID star snapshot on normal days, full search once a week (or with `--full` / when filters change), then trending → READMEs → enrich → index → warm the page cache. Waits out hourly rate limits. Safe to stop and run again. |
| `ossdex-collector prune [--yes]` | Delete hidden repos (asks first). |
| `ossdex-collector status` | Show what is in the database. |
| `ossdex-collector warm` | Read the hot tables once so the OS keeps them in memory. `update` already runs it at the end; run it by hand after a reboot or restart. |
| `ossdex-collector schedule install` | Run `update` daily (prints the crontab line to add with `crontab -e`). |
| `ossdex-server serve [--workers N]` | MCP + website + API on port 8200. |
| `ossdex-server mcp [--transport stdio\|sse\|streamable-http]` | MCP only (stdio by default, for local clients). |
| `ossdex-server claude-config [--install]` | Connect Claude Desktop to this computer's ossdex. |

Prefix each command with `uv run --package <package>`, as in the quick start.

## Hosting it publicly

Cloud assistants (claude.ai, ChatGPT, the Gemini app) need a public HTTPS URL. [deploy/README.md](README.md) is
the step-by-step guide. This folder also has a `Caddyfile`, a systemd unit, a cron file, an env template and a
script that limits the firewall to Cloudflare. Set `OSSDEX_PUBLIC_HOST` to the hostname.

The public server:

- answers from the database only, with no GitHub calls and no token (data is as fresh as the last collector run)
- never looks at the machine it runs on; the caller passes OS and habits
- shows only a ~1,500 character README excerpt plus a GitHub link, because READMEs belong to their authors
- has no accounts. Limits per client IP: a rate limit (429 + `Retry-After`), a cap on requests in flight (503), a cap on query-string size (414), and 5 seconds per query
- runs one request per worker at a time, so set `OSSDEX_WORKERS` to your CPU cores. Repeated questions come from an in-process cache (warmed on startup and after each collector commit), and `/api/*` sends `Cache-Control: public, max-age=300` (`60` for `/api/status`). Add a Cloudflare Cache Rule (`http.host eq "<host>" and starts_with(http.request.uri.path, "/api/") and http.request.uri.path ne "/mcp"`, Eligible for cache, Respect origin `Cache-Control`) so repeat visitors and the home page are served at the edge without touching the VPS. Verify after deploy by running `curl -I https://<host>/api/facets` twice and confirming `cf-cache-status: HIT`. Test your machine with `scripts/loadtest.py`.

### Where to run it

- **One machine:** run both programs on your laptop. This is the simplest setup.
- **One VPS:** run the collector on cron and the server under systemd, sharing the same `data/ossdex.db`. This is good for a public MCP.
- **Fetch on a server, browse locally:** copy a safe snapshot.
  ```sh
  # on the server
  sqlite3 data/ossdex.db "VACUUM INTO 'data/ossdex-snapshot.db'"
  # locally (delete ossdex.db-wal and ossdex.db-shm first)
  scp server:/path/to/ossdex/data/ossdex-snapshot.db data/ossdex.db
  ```
  Never copy the live `ossdex.db` directly. Recent writes sit in `ossdex.db-wal`, and a plain copy can be corrupt.

## Collector limits

- **GitHub search returns at most 1,000 results per query.** Discovery splits the star range (and creation date) into small slices. One star count on one day with over 1,000 repos would still be cut off, and the run tells you when that happens.
- **Rate limits & concurrency:** GitHub allows 5,000 GraphQL points per hour. The collector sends up to `OSSDEX_FETCH_WORKERS` (default 3) requests concurrently with a 0.25 s start spacing:
  - `update` waits out hourly rate-limit resets (up to 3,700 s, shared across all workers) so one daily cron run finishes; standalone commands (`discover`, `refresh`, `readmes`) wait up to 120 s and stop cleanly to resume later
  - secondary rate limits (403/429) back off, drop to 1 worker for the rest of the run, and retry
  - server errors (5xx) back off and retry, halving search page sizes if GitHub times out
  - daily `update` runs a small recent-repo search (`OSSDEX_RECENT_DAYS`) plus a light ID-based star snapshot (1 point per 100 repos, skipping topics/issues/funding) for every other repo; the full search runs every `OSSDEX_FULL_SEARCH_DAYS` days (or with `--full`, or when `min_stars` / `exclude_topics` / `require_license` changes)

  A failed slice is retried on the next run. On Linux, cron wraps `update` in `flock -n -E 0` so a long weekly run never overlaps the next day's trigger.
- **First run is big:** about 60,000 repos at 1,000+ stars (counted in October 2026) and roughly 2,500 README requests. Expect it to take under an hour, though that is an estimate.
- **`--dry-run` is an upper bound.** License and other filters apply later, so fewer repos are saved.
- **No past star history.** It starts the day you first run it. To keep the table small, a repo's star count is saved only on days it changed (and at least every 30 days); growth numbers read the latest saved value on or before each date.
- **Star history is kept for 30 days.** Each `update` deletes older snapshots (keeping each repo's newest row on the cut-off day as its baseline). Run `VACUUM` once after the first prune to shrink the file.
- **Collector gaps hide growth.** If the collector skipped days, growth windows (1d/7d/30d) that span the gap show nothing instead of a month of growth in one day; `ossdex-collector status` prints a warning, and the numbers return as the gap ages out. One missed day is tolerated.
- **Daily rebuild is incremental.** After each run only the repos that changed are re-derived into the lookup tables. The first run after an upgrade, or `--full-rebuild`, rebuilds everything.

## Settings

Collector, in `.env`:

| variable | default | meaning |
|---|---|---|
| `GITHUB_TOKEN` (or `OSSDEX_GITHUB_TOKEN`) | falls back to `gh auth token` | collector only |
| `OSSDEX_MIN_STARS` | `1000` | star threshold |
| `OSSDEX_EXCLUDE_TOPICS` | `awesome-list,awesome,books,tutorial,interview` | topics to skip |
| `OSSDEX_REQUIRE_LICENSE` | `true` | `false` keeps unlicensed repos |
| `OSSDEX_FETCH_WORKERS` | `3` | concurrent GitHub requests in the collector (auto-drops to 1 on secondary limits) |
| `OSSDEX_RECENT_DAYS` | `30` | creation window (days) for daily recent-repo search |
| `OSSDEX_FULL_SEARCH_DAYS` | `7` | days between weekly full GitHub searches |
| `OSSDEX_CONTACT_EMAIL` | none | public address for takedown requests; sent in the collector User-Agent and shown on the website's Privacy & Terms page (use a dedicated address) |
| `OSSDEX_PUBLIC_URL` | `https://ossdex.julianlai.space` | site address sent in the collector User-Agent |
| `OSSDEX_README_MIN_STARS` | `0` | keep READMEs and their search chunks only for repos with at least this many stars; `0` keeps them for every collected repo |
| `OSSDEX_DATA`, `OSSDEX_DB` | `data`, `data/ossdex.db` | where files are stored |
| `OSSDEX_HOME` | nearest workspace root | folder with `.env`, `data/`, `web/` |

Server:

| variable | default | meaning |
|---|---|---|
| `OSSDEX_PUBLIC_HOST` | – | public hostname for MCP; also turns rate limits on |
| `OSSDEX_WORKERS` | `1` | worker processes (use your CPU core count) |
| `OSSDEX_MAX_QUERIES` | `1` | queries at once per worker |
| `OSSDEX_QUERY_TIMEOUT` | `5` | seconds per request, queue time included |
| `OSSDEX_RATE_LIMIT` | on if `OSSDEX_PUBLIC_HOST` is set | `on` / `off` |
| `OSSDEX_RATE_WEB`, `OSSDEX_RATE_MCP` | `120`, `600` | requests per minute per IP for `/api` and `/mcp` |
| `OSSDEX_MAX_INFLIGHT_API`, `OSSDEX_MAX_INFLIGHT_MCP` | `64`, `32` | requests handled at once per process |
| `OSSDEX_TRUSTED_PROXIES` | – | extra proxy addresses or CIDR ranges whose `CF-Connecting-IP` is trusted |
| `OSSDEX_WEB_DIST` | `web/dist` | where the built UI is |

## Development

- `uv run pytest` runs offline, using a fake GitHub and a sample database.
- `cd web && npm run build` type-checks and builds the UI.

ossdex began as a copy of `trenshift-web` (the UI and MCP code), with its own collector and database.
They share no files at run time, so a fix to the shared parts may need to be made in both.
