# AGENTS.md — Agent Guide for `self-telegram-bot`

This repository contains a Cloudflare Workers + GitHub Actions bot for Telegram and Bale. It scrapes public Telegram channel previews, forwards encrypted message archives, downloads direct URLs or GitHub repositories into encrypted chunked streams, and provides an admin control panel through bot commands and inline keyboards.

All documentation in this repository is written in English. Keep it English and accurate.

## Mandatory Rules for Future Changes

1. **Documentation sync is mandatory.**
   - Whenever you add, remove, rename, or change any bot command, command alias, inline callback/button, reply flow, message auto-detection, npm script, workflow input/name, CLI command/menu entry, or security rule, update [`COMMANDS.md`](./COMMANDS.md) in the same change.
   - Whenever architecture, environment variables, secrets, configuration keys/defaults, deployment steps, or project conventions change, update this file (`AGENTS.md`) and [`GITHUB_SETUP.md`](./GITHUB_SETUP.md).
   - Documentation must describe the source code as it actually is. Do not copy stale text from old docs or planning notes.
2. **Keep the separate CLI repository synchronized.**
   - The CLI lives outside the main repository at `/mnt/Archive/Apps/0-LINUX/cloudflare-bot-cli` and is symlinked as `cli/` (ignored by the main repo).
   - When bot commands, aliases, auth/encryption formats, project paths, or workflow behavior change, update the CLI too: `app.sh`, `gui/` pages/bridge/helper, and `launcher.sh.example`.
   - Keep real secrets (`launcher.sh`, `.dev.vars`, tokens) out of tracked files. `launcher.sh` is ignored by the CLI repository.
3. **Never break the security invariants below.** Protected configuration commands must always require AES encryption plus a fresh timestamp. Never weaken admin authentication or commit plaintext secrets.
4. **Do not overwrite production state.** `data/data.json` is tracked and contains AES-encrypted production configuration. Do not replace it with plaintext or regenerate it without the real `AES_SECRET`.
5. **Run verification before finishing** (see Testing and Formatting).
6. **Do not create commits/pushes unless the user requests them.** The working tree may intentionally contain uncommitted edits.

## Architecture Overview

```
Telegram / Bale users (admin chat only)
        │ webhook
        ▼
Cloudflare Workers: src/index.js (Telegram) / src/bale.js (Bale)
        │ GitHub REST API workflow_dispatch / cancel
        ▼
GitHub Actions workflows in .github/workflows/
  ├─ scrape.yml      -> scripts/scrape.js       (scrape t.me/s/<channel>, send .msg, update KV)
  ├─ downloader.yml  -> scripts/stream_downloader.js (URL/repo -> encrypted chunks + .self manifest)
  └─ manage.yml      -> scripts/worker_manager.js    (config, deploy, backup, repo create/list/scrape)
        │
        ▼
Bot API (Telegram or Bale) notifications and documents
Cloudflare KV (key `LAST_IDS`) for scraper state
data/data.json (AES-encrypted production config)
```

### Repository Layout

| Path | Purpose |
| --- | --- |
| `src/index.js` | Telegram Worker: webhook, commands, callback queries, direct URL/encrypted payload detection, workflow dispatch/cancel. No cron trigger. |
| `src/bale.js` | Bale Worker: same admin features for Bale plus a 30-minute cron trigger (`*/30 * * * *`) that dispatches `scrape.yml`. Falls back to `BOT_TOKEN` only if `BALE_BOT_TOKEN` is unset. |
| `scripts/crypto.js` | Shared crypto helpers: AES-256-CBC with random 16-byte IV prepended, stream cipher helpers, `.self` filename encryption. |
| `scripts/scrape.js` | Scrapes public Telegram channel web previews (`https://t.me/s/<channel>`), encrypts messages, sends `.msg` files, and stores per-channel last IDs in Cloudflare KV key `LAST_IDS`. |
| `scripts/stream_downloader.js` | Resolves direct or encrypted URLs, clones GitHub/GitLab/Bitbucket repos (private GitHub clone using `GITHUB_TOKEN`), streams/chunks/encrypts, uploads parts to Bale or Telegram storage channels, sends encrypted `.self` manifest to user. |
| `scripts/worker_manager.js` | GitHub Action manager: validates protected config values, updates/commits `data/data.json`, deploys workers, creates repo backups, creates GitHub repos, lists/scrapes channels. |
| `scripts/manage_data.js` | Local data and file crypto utility used by npm scripts. |
| `data/data.json` | Tracked, AES-encrypted production configuration. Never commit it plaintext. |
| `data/data.json.example` | Plaintext example configuration (current schema, no `last_ids`). |
| `.dev.vars.example` | Local Worker/script environment template; copy to ignored `.dev.vars`. |
| `wrangler.jsonc` | Telegram Worker config: main `src/index.js`, public `GITHUB_*` vars, no cron, no stale KV/secret vars. |
| `wrangler.bale.jsonc` | Bale Worker config: main `src/bale.js`, public `GITHUB_*` vars, cron every 30 minutes. |
| `.github/workflows/` | `scrape.yml`, `downloader.yml`, `manage.yml`. |
| `worker-configuration.d.ts` | Wrangler-generated environment typings; keep its env interface aligned if config vars change. |
| `test/scraper.test.mjs` | Node test suite using `node:test`; network calls are mocked where applicable. |
| `COMMANDS.md` | Complete English command/workflow/CLI reference generated from source behavior. |
| `GITHUB_SETUP.md` | English deployment and secrets setup guide. |
| `cli/` | Symlink to the separate CLI repository (ignored by main repo; see CLI section). |

## Data Flow Details

### Scraper (`scrape.yml` -> `scripts/scrape.js`)
- Triggered by Bale Worker cron every 30 minutes, by exact `/check` or `/scrape` commands, by the `action:scrape_now` callback, or by HTTP `/trigger` / `/scrape` on either Worker. The manager also has a separate single-channel `scrape_channel` action.
- Reads `data/data.json` (or legacy plaintext), exits successfully if `workflow_enabled === false`.
- Chooses `target_channels` from config, otherwise fallback comma-separated `TARGET_CHANNELS` env.
- Reads/writes last message IDs in Cloudflare KV key `LAST_IDS` using `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_KV_NAMESPACE_ID`. It does **not** commit state to git.
- Sends encrypted payload (`<timestamp>.msg`) to Telegram (`BOT_TOKEN` + `MY_CHAT_ID`) when `telegram_enabled !== false`, and to Bale (`BALE_BOT_TOKEN` + `BALE_CHAT_ID`) when `bale_enabled !== false`. Encryption occurs when `encryption_enabled !== false && AES_SECRET`.
- `scrape.yml` has `contents: read` only; do not add a commit/push step back.

### Downloader (`downloader.yml` -> `scripts/stream_downloader.js`)
- Triggered by a direct URL or encrypted payload sent to the bot, `/repo`/`/dl` commands, or callbacks (repo prompt).
- Inputs: `url`, `user_chat_id`, `progress_msg_id`, `platform` (`bale` default, or `telegram`).
- `PLATFORM` selects Bot API base (`tapi.bale.ai` vs `api.telegram.org`), bot token (`BALE_BOT_TOKEN` vs `BOT_TOKEN`), and storage channel (`BALE_STORAGE_CHANNEL_ID` vs `TELEGRAM_STORAGE_CHANNEL_ID`, with config fallback).
- Repo URLs matching GitHub/GitLab/Bitbucket or `*.git` are cloned and zipped; otherwise direct HTTP download.
- Streams data through AES-256-CBC if encryption is enabled, splits into chunks (default 20 MB, hard-capped at 40 MB for Bale upload limits), uploads parts to storage channel with retries, sends encrypted `.self` manifest to user, and removes temp files.
- Telegram manifests include each part's `file_path` from `getFile` so the CLI can download parts from Telegram's file endpoint; Bale manifests use `file_id`.
- Progress messages include a cancel button callback `dlcancel:<GITHUB_RUN_ID>` when `GITHUB_RUN_ID` is available; Workers cancel the GitHub run via REST API.
- `GITHUB_TOKEN` is used for private GitHub clone (`x-access-token` URL replacement).

### Manager (`manage.yml` -> `scripts/worker_manager.js`)
- Triggered by admin commands/callbacks. Requires `contents: write` because `set_config` commits/pushes `data/data.json`.
- Actions: `set_config`, `list_channels`, `deploy_worker`, `repo_backup`, `create_repo`, `scrape_channel`.
- `set_config` accepts only protected keys and enforces timestamped AES validation (max drift 300 seconds), supports `toggle`, then updates `data/data.json`, forces `encryption_enabled = true`, and commits/pushes `chore: update state [skip ci]`.
- `notifyAdmin` encrypts manager replies with `AES_SECRET` (short messages as `aes:<hex>` text, long messages as `output.enc` document) and sends through `PLATFORM` using `BOT_TOKEN` or `BALE_BOT_TOKEN` to `ADMIN_CHAT_ID` (provided by `manage.yml` input from Worker).
- `deploy_worker` runs `npx wrangler deploy --config <wrangler.jsonc|wrangler.bale.jsonc>`; optional encrypted `WORKER_PAYLOAD` zip is decrypted to `temp_worker.zip` and unzipped. Cloudflare credentials come from env (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`).
- `repo_backup` requires `AES_SECRET`; zips the workspace excluding `node_modules`, `.git`, `.wrangler`, `.self-cache`, `.dev.vars*`, `.env*`, `cli/`, `temp_worker.zip`, and `*.zip`, then encrypts and sends `repo_backup.enc`.
- `create_repo` uses `GITHUB_TOKEN` (needs repository creation scope) to create a private `"Created via Bot Worker Manager"` repository and returns its URL.
- `scrape_channel` requires `AES_SECRET`; decrypts/validates the channel input, fetches the latest `MESSAGE_LIMIT` messages (default 50, pagination max 200), and sends an encrypted JSON document named `messages` with caption `✅ OK`.
- `notifyAdmin` refuses to send plaintext encrypted manager messages if `AES_SECRET` is missing.

## Security Invariants

- **Strict admin authorization:** Workers require `ADMIN_CHAT_ID`; if missing or sender/callback chat ID mismatches, requests are dropped (Telegram callbacks answer with an authorization error; everything else silently returns `OK`). Never make admin auth optional.
- **AES-256-CBC format:** `scripts/crypto.js` derives a 32-byte key via SHA-256 of `AES_SECRET`; encryption output is `16-byte random IV || ciphertext`. Wire format for values is `aes:<hex>`; raw even-length lowercase/uppercase hex (`>= 32` chars) is also accepted for compatibility.
- **Anti-replay protected config:** Values for protected keys must decrypt to `<unix_timestamp>:<value>`, where timestamp is seconds (9-13 digits accepted; values > 1e11 are treated as milliseconds) and absolute drift from current time must be `<= 300` seconds. Missing timestamp, invalid ciphertext, plaintext, wrong secret, expired timestamp, invalid type, or empty storage ID must be rejected.
- **Protected keys:** `bale_enabled`, `telegram_enabled`, `workflow_enabled`, `chunk_size_mb`, `bale_storage_channel_id`, `telegram_storage_channel_id`, `add_channel`, `remove_channel`, `set_channels`.
- **Protected value parsing:**
  - Booleans accept `false/0/off/disable/disabled`, `true/1/on/enable/enabled`, and `toggle` (flips current boolean).
  - `chunk_size_mb` must be integer 1-100.
  - Storage IDs must be non-empty strings.
  - Channel names strip leading `@`; `set_channels` accepts JSON array or comma/whitespace-separated values.
- **Worker/manager notifications:** `worker_manager.js` encrypts output; the Worker menus use plaintext short control instructions but never leak secrets. Keep tokens and secret values out of logs and tracked files.
- **Removed stale names:** Do not reintroduce `GITHUB_WORKFLOW`, `START_REPLY_TEXT`, `LAST_IDS` KV binding in Wrangler configs, or `last_ids` in `data/data.json` / `data/data.json.example`. Scraper state lives in Cloudflare KV key `LAST_IDS` and `data/last_ids.json` is obsolete.
- **Auth & secrets source:** GitHub Actions secrets are injected via workflow `env`; Worker secrets via `wrangler secret put`. Public Worker vars (`GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH`) live in `wrangler*.jsonc`.

## Environment Variables, Secrets, and Configuration

### Public Worker Variables (`wrangler.jsonc`, `wrangler.bale.jsonc`)

| Name | Example | Used by | Notes |
| --- | --- | --- | --- |
| `GITHUB_OWNER` | `selfmmp` | both Workers | GitHub owner for workflow dispatch/cancel. |
| `GITHUB_REPO` | `cloud` | both Workers | GitHub repo name. |
| `GITHUB_BRANCH` | `main` | both Workers | Ref used for `workflow_dispatch`. |

### Worker Secrets (set with `npx wrangler secret put <NAME> --config <config>`)

| Name | Worker | Required | Description |
| --- | --- | --- | --- |
| `BOT_TOKEN` | Telegram (`wrangler.jsonc`); Bale fallback | Yes (Telegram); optional Bale fallback | Telegram bot token from @BotFather. In Bale worker, `BALE_BOT_TOKEN` takes precedence. |
| `BALE_BOT_TOKEN` | Bale (`wrangler.bale.jsonc`) | Yes for Bale | Bale bot token from Bale BotFather. |
| `ADMIN_CHAT_ID` | both Workers | Yes | Numeric chat ID allowed to operate the bot and receive manager output. |
| `GITHUB_TOKEN` | both Workers | Yes | GitHub token with `actions:write` + repo access for workflow dispatch and run cancel. |

### Scraper (`scripts/scrape.js`, `scrape.yml`)

| Name | Required | Description |
| --- | --- | --- |
| `BOT_TOKEN` | Conditional | Telegram bot token; required with `MY_CHAT_ID` to send Telegram archive. |
| `MY_CHAT_ID` | Conditional | Telegram destination chat ID. |
| `BALE_BOT_TOKEN` | Conditional | Bale bot token; required with `BALE_CHAT_ID` to send Bale archive. |
| `BALE_CHAT_ID` | Conditional | Bale destination chat ID. |
| `AES_SECRET` | Required for encrypted config/payloads | Shared AES secret for `data/data.json` and `.msg` payloads. |
| `TARGET_CHANNELS` | Optional | Comma-separated fallback target channels when `data.json` `target_channels` is empty. |
| `CLOUDFLARE_API_TOKEN` | Yes | Token with Workers KV edit permission. |
| `CLOUDFLARE_ACCOUNT_ID` | Yes | Cloudflare account ID. |
| `CLOUDFLARE_KV_NAMESPACE_ID` | Yes | KV namespace ID used for key `LAST_IDS`. |

Scraper state config keys in `data/data.json`: `workflow_enabled`, `telegram_enabled`, `bale_enabled`, `encryption_enabled`, `chunk_size_mb`, `bale_storage_channel_id`, `telegram_storage_channel_id`, `target_channels`. (`last_ids` is not stored here.)

### Stream Downloader (`scripts/stream_downloader.js`, `downloader.yml`)

| Name | Required | Description |
| --- | --- | --- |
| `DOWNLOAD_URL` | Yes (env or argv[2]) | Direct URL, repo URL, or AES-encrypted payload (`aes:<hex>` or raw hex, optionally timestamped inside plaintext). |
| `USER_CHAT_ID` | Yes (env or argv[3]) | User chat ID to edit progress and send manifest. |
| `PROGRESS_MSG_ID` | Optional (env or argv[4]) | Message ID to edit with progress/cancel button; `0` skips edits. |
| `PLATFORM` | Optional | `bale` (default) or `telegram`. |
| `AES_SECRET` | Yes for encrypted flow | Shared AES secret; required to decrypt config/inputs and encrypt output. |
| `BOT_TOKEN` | Yes when `PLATFORM=telegram` | Telegram bot token. |
| `BALE_BOT_TOKEN` | Yes when `PLATFORM=bale` | Bale bot token. |
| `BALE_STORAGE_CHANNEL_ID` | Conditional | Bale channel ID for uploaded chunks; falls back to config `bale_storage_channel_id`. |
| `TELEGRAM_STORAGE_CHANNEL_ID` | Conditional | Telegram channel ID for uploaded chunks; falls back to config `telegram_storage_channel_id`. |
| `CHUNK_SIZE_MB` | Optional | Chunk size in MB; overrides config `chunk_size_mb`; capped at 40 MB. |
| `GITHUB_TOKEN` | Optional | Used for private GitHub repo clone; workflow falls back to built-in token. |
| `GITHUB_RUN_ID` | Automatic in Actions | Builds `dlcancel:<run_id>` callback button. |

### Worker Manager / Manage Workflow (`scripts/worker_manager.js`, `manage.yml`)

| Name | Required | Description |
| --- | --- | --- |
| `ACTION` | Yes | One of `set_config`, `list_channels`, `deploy_worker`, `repo_backup`, `create_repo`, `scrape_channel`. |
| `CONFIG_KEY` | For `set_config` | Protected config key; also fallback raw channel name in `scrape_channel` if `CHANNEL_NAME` unset. |
| `CONFIG_VALUE` | For `set_config` | Timestamped AES-encrypted value; fallback limit in `scrape_channel` if `MESSAGE_LIMIT` unset. |
| `WORKER_TYPE` | For `deploy_worker` | `bale`, `telegram`, or custom (anything non-`bale` uses `wrangler.jsonc`). |
| `WORKER_PAYLOAD` | Optional | Base64 encrypted zip payload for worker deployment. |
| `NEW_REPO_NAME` | For `create_repo` | New GitHub repository name. |
| `CHANNEL_NAME` | For `scrape_channel` | Target channel or encrypted channel payload. |
| `MESSAGE_LIMIT` | Optional | Scrape limit, default `50` (workflow input default `"50"`). |
| `ADMIN_CHAT_ID` | Yes for notifications | Manager notification recipient; workflow passes `inputs.admin_chat_id` from Worker. |
| `PLATFORM` | Optional | `bale` (default) or `telegram` for notifications. |
| `AES_SECRET` | Yes | Shared AES secret for validation, state encryption, backup, notifications. |
| `BALE_BOT_TOKEN` / `BOT_TOKEN` | Conditional | Tokens for sending manager notifications via Bale / Telegram. |
| `GITHUB_TOKEN` | Yes for git push/create repo | Workflow falls back to built-in `github.token` for push; `create_repo` needs a PAT with repository creation scope (repo/workflow permissions). |
| `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` | Yes for deploy | Used by `npx wrangler deploy` in workflow. |

### Workflow Dispatch Inputs

- **`scrape.yml`**: no inputs. Manual dispatch from GitHub UI or via Worker `/trigger`/`/scrape` or bot commands.
- **`manage.yml`**: `action` (required), `config_key`, `config_value`, `worker_type`, `worker_payload`, `new_repo_name`, `channel_name`, `message_limit` (default `"50"`), `admin_chat_id`, `platform` (default `"bale"`).
- **`downloader.yml`**: `url` (required), `user_chat_id` (required), `progress_msg_id` (required), `platform` (default `"bale"`).

### Local / CLI Environment

| Name | Description |
| --- | --- |
| `AES_SECRET` | Shared key; also read from project `.dev.vars` by CLI/GUI if env unset. |
| `PROJECT_ROOT` | Path to `self-telegram-bot` repo for CLI `app.sh` and GUI; `launcher.sh.example` exports it. Auto-detection checks env, cwd/parents, and script-relative paths. |
| `SELF_BASE_URL` | Base URL for downloading `.self` parts (`${BASE_URL}/${file_id}` or Telegram `file_path`). |
| `NO_PAUSE` | Set `1` in CLI non-interactive mode to skip the final Enter prompt. |

GitHub Actions built-in secrets/variables referenced by workflows: repository Actions secrets (`BOT_TOKEN`, `BALE_BOT_TOKEN`, `MY_CHAT_ID`, `BALE_CHAT_ID`, `TARGET_CHANNELS`, `AES_SECRET`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_KV_NAMESPACE_ID`, `BALE_STORAGE_CHANNEL_ID`, `TELEGRAM_STORAGE_CHANNEL_ID`, optional `GITHUB_TOKEN`) and repository variable `CHUNK_SIZE_MB` (optional). `ADMIN_CHAT_ID` is a Worker secret and, for `manage.yml`, a workflow input rather than a repository secret.

## CLI Sync Contract

- CLI repository path: `/mnt/Archive/Apps/0-LINUX/cloudflare-bot-cli` (main-repo symlink `cli/`). It is a separate git repository; do not commit it into the main repo.
- Required sync points:
  - `app.sh`: command generator list (`/telegram`, `/bale`, `/workflow`, `/chunk`, `/storage`, `/add_channel`, `/del_channel`, `/set_channels`, `/repo`, `/scrap`), timestamped encryption, toggle support (`true`/`false`/`toggle`), decrypt/open `.self`/`.msg`/`.enc`, direct file argument, `PROJECT_ROOT` resolution, `SELF_BASE_URL`, `.self-cache` reuse.
  - `gui/widgets/command_page.py`: same command list and validation; `gui/crypto_bridge.py`, `gui/crypto_cli.js`, `gui/project_root.py`, `gui/main.py`, `gui/widgets/decrypt_page.py`, `gui/widgets/repo_page.py` must stay consistent with project root and crypto API.
  - `launcher.sh.example`: exports `PROJECT_ROOT`, `AES_SECRET`, optional `SELF_BASE_URL`. Keep `launcher.sh` ignored and never copy its secrets into tracked files.
- CLI encryption helper dynamically imports `scripts/crypto.js` via `pathToFileURL` (ESM) — do not reintroduce CommonJS `require()` of that ESM file.
- Python GUI uses PyQt5 and calls `node gui/crypto_cli.js <action> <json>` (with `AES_SECRET`, `PROJECT_ROOT`). `.self` open reuses `app.sh` output path line `OUTPATH:`.
- Test CLI from an unrelated cwd with `PROJECT_ROOT` exported, and from the project root without it. Run `bash -n app.sh`, `node --check gui/crypto_cli.js`, and `python3 -m py_compile` on GUI files.

## Testing, Formatting, and Conventions

- Runtime: Node.js 20+, ES modules (`"type": "module"`), Wrangler 4.x, Python 3 + PyQt5 for CLI GUI.
- Formatting: `.prettierrc` uses tabs, single quotes, semicolons, print width 140. Follow existing style per file.
- Test suite: `npm test` runs `node --test test/scraper.test.mjs`. Keep tests runnable offline; mock `fetch` instead of depending on live network. Current tests cover scraper parsing, crypto, downloader helpers (encrypted/timestamped URL resolution, upload retries), encrypted data load/save, worker manager protected config anti-replay/toggle, and file encryption/decryption.
- Syntax checks: `node --check src/index.js src/bale.js scripts/*.js` and `bash -n app.sh` for CLI; avoid introducing syntax/typing errors in `worker-configuration.d.ts`.
- Local dev: `npm run dev:telegram`, `npm run dev:bale`; fill `.dev.vars` from `.dev.vars.example`. Wrangler configs keep public `GITHUB_*` vars only.
- Deployment: `npm run deploy:telegram` and `npm run deploy:bale` (or `npm run ship`). `npm run ship` pulls/pushes `main` then deploys Bale and Telegram workers. Bale worker owns the 30-minute cron; Telegram worker has no cron.
- When editing docs, avoid stale references: `BOT_COMMANDS.md` is removed/replaced by `COMMANDS.md`; `WORKERS.md` was duplicate boilerplate; `implementation_plan.md` is ignored local planning, not a source of truth.
- Keep changes minimal and consistent with existing patterns; do not add packages unless necessary.

## Pre-Finish Checklist

- [ ] Source changes reviewed; no stale env/config names (`GITHUB_WORKFLOW`, `START_REPLY_TEXT`, Wrangler `LAST_IDS` binding, `data/last_ids.json`, `data.json` `last_ids`) reintroduced.
- [ ] `COMMANDS.md` updated for every command/alias/callback/workflow/CLI change.
- [ ] `AGENTS.md` and `GITHUB_SETUP.md` updated for env/secret/architecture/deployment changes.
- [ ] Separate CLI repo synchronized and syntax-checked; no secrets in tracked CLI files.
- [ ] `npm test` passes; targeted `node --check`/`bash -n`/Python compile checks pass.
- [ ] Production `data/data.json` left encrypted and untouched unless intentionally changed with the real secret.
