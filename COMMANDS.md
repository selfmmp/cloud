# COMMANDS.md — Complete Command, Callback, Workflow, and CLI Reference

This file documents the actual behavior of the source code in `src/index.js`, `src/bale.js`, `scripts/*.js`, `.github/workflows/*.yml`, `package.json`, and the separate CLI repository (`/mnt/Archive/Apps/0-LINUX/cloudflare-bot-cli`, symlinked as `cli/`).

**Keep this file in sync whenever commands, aliases, callbacks, reply flows, workflows, npm scripts, CLI menus, or security behavior change.** See `AGENTS.md` for env/secret details and mandatory sync rules.

## Common Behavior

- Two Workers respond to updates:
  - Telegram: `src/index.js`, configured by `wrangler.jsonc` (no cron trigger).
  - Bale: `src/bale.js`, configured by `wrangler.bale.jsonc` (cron `*/30 * * * *` dispatches `scrape.yml`).
- **Admin-only:** `ADMIN_CHAT_ID` must be set and match the sender/callback chat ID. Mismatched or unauthorized requests are dropped silently (Telegram callback queries receive an authorization error answer). Unauthorized messages return HTTP `200 OK` without side effects.
- All commands/aliases are case-insensitive where regex `/i` is used; exact-match commands (`/start`, `/check`, etc.) are compared as trimmed text.
- Bale Worker token is `BALE_BOT_TOKEN || BOT_TOKEN`; Telegram Worker uses `BOT_TOKEN`.
- Both Workers expose HTTP endpoints:
  - `GET /` (or any non-POST request to another path): status string.
  - `GET`/`POST /trigger` and `/scrape`: dispatches `scrape.yml`, responds JSON `{ success, ... }` with HTTP 200 on success or 500 on failure.
  - `POST` webhook path (any path not caught above): parses Bot API update JSON.

## Bot Text Commands (Both Telegram and Bale)

The following commands are implemented in both `src/index.js` and `src/bale.js` unless noted. "Encrypted" means the Worker requires a value starting with `aes:` or raw even-length hex of at least 32 characters; protected config commands are then decrypted and timestamp-validated by `scripts/worker_manager.js` (max drift 300 seconds).

| Command(s) / aliases | Arguments | Action / Workflow | Notes |
| --- | --- | --- | --- |
| `/start`, `/menu`, `/admin` | none | Sends main admin inline menu (`menu:*` buttons). | Exact text match. |
| `/check`, `/scrape` | none | Dispatches `scrape.yml`; replies `✅ OK` or `🔴 Error`. | Exact text match. `/scrape <arg>` is handled as the channel scrape command below. |
| `/chunk <value>`, `/set_chunk <value>` | Encrypted integer `1-100` | `manage.yml` `action=set_config`, `config_key=chunk_size_mb` | Protected value must decrypt to `<timestamp>:<1-100>` and be fresh (`<=300s`). |
| `/storage <value>`, `/set_storage <value>` | Encrypted storage channel ID | `set_config` `config_key=telegram_storage_channel_id` (Telegram Worker) or `bale_storage_channel_id` (Bale Worker). | Non-empty value required after decryption. |
| `/telegram [value]`, `/set_telegram [value]` | Encrypted boolean/toggle | `set_config` `config_key=telegram_enabled` | Missing/invalid/plaintext value replies `🔴 Error: Encrypted value required`. Boolean accepts true/false synonyms or `toggle`. |
| `/bale [value]`, `/set_bale [value]` | Encrypted boolean/toggle | `set_config` `config_key=bale_enabled` | Same validation as `/telegram`; applies to both Workers. |
| `/workflow [value]`, `/scraper [value]`, `/set_workflow [value]` | Encrypted boolean/toggle | `set_config` `config_key=workflow_enabled` | Same validation; disables scraper when false. |
| `/scrap <channel> [limit]`, `/scrape <channel> [limit]` | Encrypted channel name (or `@name` inside ciphertext), optional numeric limit (default `50`) | `manage.yml` `action=scrape_channel` | Worker requires encrypted channel token; manager strips leading `@`, decrypts, checks timestamp if present, scrapes latest `limit` messages, sends encrypted document. |
| `/channels`, `/list_channels` | none | `manage.yml` `action=list_channels` | Manager sends encrypted channel list to admin chat. |
| `/add_channel <name>`, `/addchannel <name>`, `/channel add <name>` | Encrypted channel username | `set_config` `config_key=add_channel` | Adds channel to `target_channels` if not already present; strips `@`. |
| `/del_channel <name>`, `/delchannel <name>`, `/remove_channel <name>`, `/removechannel <name>`, `/channel del <name>` | Encrypted channel username | `set_config` `config_key=remove_channel` | Removes channel from `target_channels`. |
| `/set_channels <value>`, `/setchannels <value>` | Encrypted list (JSON array or comma/whitespace-separated names) | `set_config` `config_key=set_channels` | Replaces `target_channels`; strips `@`. No-op/falls through if no argument is provided. |
| `/repo <payload>`, `/clone <payload>`, `/download <payload>`, `/dl <payload>` | Direct URL, repository URL, or encrypted payload | Sends progress message and dispatches `downloader.yml` with `platform=bale` or `platform=telegram` | Encrypted payload can be `aes:<hex>` or raw hex; `scripts/stream_downloader.js` resolves it to URL. |
| `/newrepo <name>`, `/new_repo <name>`, `/createrepo <name>`, `/create_repo <name>` | GitHub repo name `[a-zA-Z0-9_.-]+` (not encrypted) | Sends processing message and dispatches `manage.yml` `action=create_repo` | Also triggerable by replying with a name to the create-repo prompt (both Workers). |

### Message Auto-Detection (No Command Needed)

Both Workers detect incoming admin text messages in these cases:

1. **Direct URL:** entire trimmed message matches `^https?://\S+$i` -> sends starting-download message, dispatches `downloader.yml` with that URL and `platform=bale|telegram`.
2. **Encrypted payload:** entire trimmed message is `aes:<hex>` or raw hex (`^[0-9a-fA-F]{32,}$` with even length) -> sends starting-download message, dispatches `downloader.yml` with encrypted payload.
   - `scripts/stream_downloader.js` `resolveDownloadUrl` accepts:
     - plain `http://`/`https://` URL;
     - `aes:<hex>` or raw hex ciphertext;
     - decrypts plaintext and, if formatted as `<unix_timestamp>:<url>` (9-13 digit timestamp prefix), strips the prefix before using the URL;
     - if plaintext does not start with `http(s)://`, returns the original input.
   - The downloader recognizes repository URLs with `isGitRepoUrl` (GitHub/GitLab/Bitbucket `https?://host/owner/repo(.git)(/)`, or any `https?://host/owner/repo.git` URL). Paths containing `/releases/`, `/archive/`, `/raw/`, `/blob/`, or `/download/` are excluded from repo mode and treated as direct downloads.
3. **Reply flows:**
   - **Both Workers:** reply to a message containing `"Create new GitHub repo"` with a valid repo name -> `manage.yml` `action=create_repo`.
   - **Bale only:** reply to a message containing `"Set Chunk Size"`, `"chunk"`, or `"تنظیم حجم هر پارت"` with a single encrypted token -> `set_config chunk_size_mb`.
   - **Bale only:** reply to a message containing `"Set Storage Channel"`, `"storage"`, or `"تنظیم کانال ذخیره‌سازی"` with an encrypted value -> `set_config bale_storage_channel_id`.
   - **Bale only:** reply to a message containing `"Download GitHub repo"` -> dispatches `downloader.yml` using the reply text as `url` (plain URL or encrypted payload).

## Inline Keyboard Callback Data

Both Workers handle the following callback data (admin chat check applies). Bale/Telegram localize button labels, but callback data is the same unless noted.

| Callback data | Platforms | Action |
| --- | --- | --- |
| `menu:main` | both | Edit message to main admin menu. |
| `menu:settings` | both | Edit message to settings menu. |
| `menu:workers` | both | Edit message to worker deployment menu. |
| `menu:github` | both | Edit message to GitHub/repo menu. |
| `menu:downloader_help` | both | Show downloader help text. |
| `action:scrape_now` | both | Answer callback and dispatch `scrape.yml`. |
| `action:list_channels` | both | Answer callback and dispatch `manage.yml` `action=list_channels`. |
| `cfg:prompt_telegram` | both | Show prompt instructing `/telegram <aes:...>`. |
| `cfg:prompt_bale` | both | Show prompt instructing `/bale <aes:...>`. |
| `cfg:prompt_workflow` | both | Show prompt instructing `/workflow <aes:...>`. |
| `cfg:prompt_chunk_size` | both | Show prompt instructing `/chunk <aes:...>`. |
| `cfg:prompt_storage_channel` | both | Show prompt instructing `/storage <aes:...>` (Telegram storage channel on Telegram Worker; Bale storage channel on Bale Worker). |
| `cfg:prompt_channels` | both | Show target-channel command hints and a `📋 List` (`action:list_channels`) button. |
| `cfg:toggle_tg`, `cfg:toggle_bale`, `cfg:toggle_workflow` | Telegram (legacy prompt aliases) | Handled as prompt aliases in Telegram Worker; not generated by current menus. |
| `cf:deploy_telegram`, `cf:deploy_bale` | both | Answer callback and dispatch `manage.yml` `action=deploy_worker` with `worker_type=telegram|bale`. |
| `gh:prompt_download_repo` | both | Show repo download prompt (`/repo ...`, URL, or encrypted payload). |
| `gh:backup_repo` | both | Answer callback and dispatch `manage.yml` `action=repo_backup`. |
| `gh:prompt_create_repo` | both | Show create-repo prompt (send `/newrepo <name>` or plain name). |
| `dlcancel:<run_id>` | both | Answer callback, cancel that GitHub Actions run via REST API, edit message with success/failure status. `<run_id>` normally comes from `GITHUB_RUN_ID` in downloader progress messages. |

## Encrypted Payload & Anti-Replay Rules

- **Crypto format:** `scripts/crypto.js` uses AES-256-CBC with SHA-256(secret) key and a random 16-byte IV prepended to ciphertext. Encrypted text values are transmitted as uppercase/lowercase hex, usually prefixed `aes:`.
- **Anti-replay timestamp:** protected config values must decrypt to `<timestamp>:<value>`. Timestamp is Unix seconds (9-13 digits; values `> 1e11` are interpreted as milliseconds). Allowed clock drift is **300 seconds**.
- **Protected config keys (manager):**
  - booleans: `bale_enabled`, `telegram_enabled`, `workflow_enabled` — accepted synonyms: `false/0/off/disable/disabled`, `true/1/on/enable/enabled`, `toggle`;
  - number: `chunk_size_mb` — integer `1..100`;
  - strings: `bale_storage_channel_id`, `telegram_storage_channel_id` (non-empty);
  - channel lists: `add_channel`, `remove_channel`, `set_channels`.
- **Error reasons:** manager rejects with `unencrypted`, `decrypt_failed`, `missing_timestamp`, `expired`, `invalid_value`, `invalid_chunk_size`, `empty_storage_id`, or unknown key. Worker command handlers also reject missing/non-encrypted tokens with `🔴 Error: Encrypted value required` (or channel name required for `/scrap`).
- **Manager replies:** encrypted with `AES_SECRET`; short messages are sent as `aes:<hex>` text, long messages as encrypted `output.enc` documents.
- **Scraper `.msg` / data files:** encrypted payload files are sent as `<unix_seconds>.msg`; `data/data.json` and `scripts/manage_data.js` use the same AES scheme. If `encryption_enabled` is false, scraper payloads/downloader manifests are plain, but protected commands still require encrypted values because the manager always enforces protection.

## Workflows

### `scrape.yml` — Telegram Channel Scraper
- **Trigger:** `workflow_dispatch` only (schedule block commented out; Bale Worker cron calls it via API every 30 minutes). Can be fired by booleans commands `/check` `/scrape`, callback `action:scrape_now`, or HTTP `/trigger`/`/scrape`.
- **Inputs:** none.
- **Permissions:** `contents: read`. Concurrency group `scraper-job`, no cancellation.
- **Steps:** checkout, Node 20, `node scripts/scrape.js` with env:
  `BOT_TOKEN`, `MY_CHAT_ID`, `BALE_BOT_TOKEN`, `BALE_CHAT_ID`, `AES_SECRET`, `TARGET_CHANNELS`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_KV_NAMESPACE_ID`.
- State is stored in Cloudflare KV key `LAST_IDS`; no git commit/push step.

### `manage.yml` — Worker and Repository Manager
- **Trigger:** `workflow_dispatch`.
- **Inputs:**
  - `action` (required): `set_config`, `list_channels`, `deploy_worker`, `repo_backup`, `create_repo`, `scrape_channel`;
  - `config_key` (optional): config key for `set_config`;
  - `config_value` (optional): encrypted value for `set_config`;
  - `worker_type` (optional): `bale`, `telegram`, or `custom` (anything not `bale` uses `wrangler.jsonc`);
  - `worker_payload` (optional): Base64 encrypted zip package;
  - `new_repo_name` (optional): new GitHub repo name;
  - `channel_name` (optional): channel to scrape;
  - `message_limit` (optional, default `"50"`): scrape limit;
  - `admin_chat_id` (optional): notification chat ID (provided by Workers);
  - `platform` (optional, default `"bale"`): notification platform.
- **Permissions:** `contents: write` (required for `set_config` state commit/push).
- **Steps:** checkout (full depth), Node 20, `node scripts/worker_manager.js` with env:
  `ACTION`, `CONFIG_KEY`, `CONFIG_VALUE`, `WORKER_TYPE`, `WORKER_PAYLOAD`, `NEW_REPO_NAME`, `CHANNEL_NAME`, `MESSAGE_LIMIT`, `ADMIN_CHAT_ID`, `PLATFORM`, `AES_SECRET`, `BALE_BOT_TOKEN`, `BOT_TOKEN`, `GITHUB_TOKEN` (`secrets.GITHUB_TOKEN || github.token`), `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- **Manager actions:**
  - `set_config`: validates protected timestamped AES value, updates `data/data.json` (forces `encryption_enabled=true`), commits `chore: update state [skip ci]` and pushes `main` (`git add -f data/data.json`), then sends `✅ OK`.
  - `list_channels`: sends encrypted list of `target_channels` or `⚠️ Empty`.
  - `deploy_worker`: optionally decrypts/unzips payload, runs `npx wrangler deploy --config wrangler.bale.jsonc` for `bale` else `wrangler.jsonc`, and sends deployment output/errors.
  - `repo_backup`: requires `AES_SECRET`; zips workspace excluding `node_modules`, `.git`, `.wrangler`, `.self-cache`, local env files, CLI files, and zip artifacts, encrypts it, and sends `repo_backup.enc`.
  - `create_repo`: uses `GITHUB_TOKEN` to POST `/user/repos` creating a private `"Created via Bot Worker Manager"` repo, returns URL.
  - `scrape_channel`: requires `AES_SECRET`; decrypts/validates channel, fetches latest `limit` messages via `scrapeLatestMessages` (web preview pagination, max 200), sends encrypted JSON document named `messages` with caption `✅ OK`.

### `downloader.yml` — Stream Downloader
- **Trigger:** `workflow_dispatch`.
- **Inputs:**
  - `url` (required): direct URL, repository URL, or encrypted payload;
  - `user_chat_id` (required): recipient chat ID;
  - `progress_msg_id` (required): message ID to edit with progress; `"0"` skips edits;
  - `platform` (optional, default `"bale"`): `bale` or `telegram`.
- **Steps:** checkout, Node 20, `node scripts/stream_downloader.js` with env:
  `DOWNLOAD_URL`, `USER_CHAT_ID`, `PROGRESS_MSG_ID`, `PLATFORM`, `BALE_BOT_TOKEN`, `BALE_STORAGE_CHANNEL_ID`, `BOT_TOKEN`, `TELEGRAM_STORAGE_CHANNEL_ID`, `AES_SECRET`, `CHUNK_SIZE_MB` (from `vars.CHUNK_SIZE_MB`), `GITHUB_TOKEN` (`secrets.GITHUB_TOKEN || github.token`).
- **Behavior:** see Downloader section in `AGENTS.md`. Cancel button callback `dlcancel:<GITHUB_RUN_ID>`; retries uploads 3 times; chunk cap 40 MB; manifest `.self` contains `platform`, `original_filename`, `total_size`, `chunk_size_mb`, `total_parts`, `encrypted`, `parts[]` (`part`, `file_id`, optional `file_path` for Telegram, `size`), `created_at`.

## HTTP Endpoints

| Endpoint | Method(s) | Worker(s) | Effect |
| --- | --- | --- | --- |
| `/` (any non-POST) | GET | both | Returns status text (`Telegram Bot Worker is active.` / `Bale Bot Worker is running.`). |
| `/trigger`, `/scrape` | GET or POST | both | Dispatches `scrape.yml`; returns JSON `{ success, status?, error? }` (HTTP 200/500). |
| Webhook path | POST | both | Parses Bot API update and handles messages/callback queries. Invalid JSON -> `400 Bad Request`. |

## npm Scripts (`package.json`)

| Script | Command / Behavior |
| --- | --- |
| `npm run deploy` | `wrangler deploy` (default Wrangler config resolution). |
| `npm run dev` | `wrangler dev`. |
| `npm run deploy:telegram` | `wrangler deploy --config wrangler.jsonc`. |
| `npm run dev:telegram` | `wrangler dev --config wrangler.jsonc`. |
| `npm run deploy:bale` | `wrangler deploy --config wrangler.bale.jsonc`. |
| `npm run dev:bale` | `wrangler dev --config wrangler.bale.jsonc`. |
| `npm run data:show` | `node scripts/manage_data.js show`. |
| `npm run data:encrypt` | `node scripts/manage_data.js encrypt`. |
| `npm run data:decrypt` | `node scripts/manage_data.js decrypt`. |
| `npm run data:set` | `node scripts/manage_data.js set` (requires args, e.g. `npm run data:set -- workflow_enabled false`). |
| `npm run url:encrypt` | `node scripts/manage_data.js encrypt_url`. |
| `npm run url:decrypt` | `node scripts/manage_data.js decrypt_url`. |
| `npm run encrypt` | `node scripts/manage_data.js encrypt_val`. |
| `npm run decrypt` | `node scripts/manage_data.js decrypt_val`. |
| `npm run encrypt:file` | `node scripts/manage_data.js encrypt_file`. |
| `npm run decrypt:file` | `node scripts/manage_data.js decrypt_file`. |
| `npm run pull` | Removes stale `.git/index.lock`, checks out `origin/main -- data/data.json` if possible, `git pull --rebase -X theirs origin main`. |
| `npm run sync` | Removes `.git/index.lock`, `git pull --rebase origin main`. |
| `npm run push` | Removes `.git/index.lock`, pull --rebase, push `origin main`. |
| `npm run ship` | Removes lock, pull --rebase, push, then `deploy:bale` and `deploy:telegram`. |
| `npm run start` | `wrangler dev`. |
| `npm test` | `node --test test/scraper.test.mjs`. |

## `scripts/manage_data.js` Direct Actions

Usage: `node scripts/manage_data.js <action> [args]`, with `AES_SECRET` from argument or environment. Actions:
- `show [secret]` — print decrypted/parsed `data/data.json`.
- `encrypt [secret]` — read `data/data.json` and write AES-encrypted binary.
- `decrypt [secret]` — read `data/data.json` and write plaintext JSON.
- `set <key> <value> [secret]` — update a top-level key (coerces `true`/`false`/numbers); preserves encrypted state if file is currently encrypted (or file absent -> plaintext).
- `encrypt_file <file> [output] [secret]` — AES-encrypt arbitrary file (default output `<file>.enc`).
- `decrypt_file <file> [output] [secret]` — AES-decrypt file with automatic output naming: `.self` -> decrypted filename + `.manifest.json`; `.enc` -> strip `.enc`; file named `messages` -> `messages.json`; zip signature -> `.zip`/`.dec.zip`; JSON -> `.json`/`.dec.json`; else `.dec`.
- `encrypt_val` / `encrypt_text` / `encrypt_string` / `encrypt_url <text> [secret]` — print `aes:<hex>`; if `<text>` names an existing file, encrypts that file instead.
- `decrypt_val` / `decrypt_text` / `decrypt_string` / `decrypt_url <cipher_or_file> [secret]` — decrypt hex/`aes:` text and print UTF-8, or decrypt file if argument is an existing file.

## CLI Repository (`/mnt/Archive/Apps/0-LINUX/cloudflare-bot-cli`, alias `cli/`)

The CLI is a separate git repository. Environment:
- `PROJECT_ROOT`: path to `self-telegram-bot`; `launcher.sh`/`launcher.sh.example` export it. `app.sh` also auto-detects from `PROJECT_ROOT`, `$PWD`, parents, and script-relative paths.
- `AES_SECRET`: required; `app.sh`/GUI read env first, then `$PROJECT_ROOT/.dev.vars` (`AES_SECRET=` line), then prompt (CLI GUI).
- `SELF_BASE_URL`: optional base URL for `.self` part downloads (`${SELF_BASE_URL}/${file_id}` or `${SELF_BASE_URL}/${file_path}` for Telegram); prompted if unset.
- `NO_PAUSE=1`: skip final "Press Enter to exit" prompt for direct file mode.

### `app.sh` Interactive Menus

Main menu (single-key choice):
1. **Generate anti-replay command** — prompts command selection, value, optional limit; encrypts value as `<timestamp>:<value>` via `scripts/crypto.js`; prints and copies command. Command list:
   - `/telegram` (bool: `true`/`false`/`toggle`)
   - `/bale` (bool)
   - `/workflow` (bool)
   - `/chunk` (integer 1-100)
   - `/storage` (channel ID)
   - `/add_channel` (username)
   - `/del_channel` (username)
   - `/set_channels` (JSON/comma list)
   - `/repo` (direct/repository URL, `http(s)://...`)
   - `/scrap` (username + limit)
2. **Encrypt text / URL** — encrypts input as timestamped `aes:<hex>` (no timestamp stripping on decrypt).
3. **Decrypt output** — submenu: (1) decrypt cipher text (`aes:...`/hex), (2) decrypt file (`.enc`/`.self`/`.msg`), (3) open `.self`/`.msg` automatically, (4) back.
4. **Repository tools** — menu: 1 Sync & Push (`npm run push`), 2 Deploy Workers/ship (`npm run ship`), 3 Deploy Telegram Worker (`npm run deploy:telegram`), 4 Deploy Bale Worker (`npm run deploy:bale`), 5 Run Tests (`npm test`), 6 Git status (`git status`), 7 Back.
5. **Exit**.

Direct file mode: `bash app.sh <path>` opens `.self` (decrypts manifest, downloads missing parts into `$PROJECT_ROOT/.self-cache/<manifest-basename>`, assembles, decrypts to `<dirname(original .self)>/<original_filename>`, cleans parts/cache and original `.self`) or `.msg` (decrypts to `.json` beside input; plaintext JSON fallback supported), printing `OUTPATH:<path>`. If `SELF_BASE_URL` is unset, it prompts unless non-interactive env supplied. Supports `NO_PAUSE=1` and avoids pauses when stdin is not a TTY.

`launcher.sh.example` exports `PROJECT_ROOT`, `AES_SECRET`, and optional `SELF_BASE_URL` before executing `app.sh`; local `launcher.sh` is ignored and may contain real secrets.

### PyQt5 GUI (`gui/`)

Launch via `launcher.sh` (or `python3 gui/main.py` with `PROJECT_ROOT`/`cwd` resolvable). Secret loading order: `AES_SECRET` env, `$PROJECT_ROOT/.dev.vars`, otherwise password dialog. Pages:
- **Commands** (`widgets/command_page.py`): command dropdown with `/telegram`, `/bale`, `/workflow` (quick buttons `true` / `false` / `toggle`), `/chunk` (1-100), `/storage`, `/add_channel`, `/del_channel`, `/set_channels`, `/repo` (URL validation), `/scrap` (with limit spinner 1-10000, default 50). Generates timestamped `aes:<hex>` command and copies to clipboard.
- **Encrypt** (`widgets/encrypt_page.py`): encrypt text/URL as timestamped `aes:<hex>`; encrypt file to `.enc`.
- **Decrypt** (`widgets/decrypt_page.py`): decrypt cipher text; decrypt file (`.enc`/`.self`/`.msg`); open `.self`/`.msg` (auto path returned from bridge; attempts desktop open via `xdg-open`/`open`).
- **Repository** (`widgets/repo_page.py`): buttons for `npm run push`, `npm run ship`, `npm run deploy:telegram`, `npm run deploy:bale`, `npm test`, `git status` in project root, showing output.

### GUI Helper CLI (`gui/crypto_cli.js`)

Internal Node helper invoked by `gui/crypto_bridge.py` via `node gui/crypto_cli.js <action> <json>` with `AES_SECRET` and `PROJECT_ROOT` env. Actions: `encrypt_timestamped` (`<ts>:value` -> `aes:<hex>`), `encrypt`, `decrypt` (returns plaintext including any timestamp prefix), `decrypt_file`, `encrypt_file`, `open_encrypted` (`.msg` -> `.json` structured result; `.self` handled by bridge via `app.sh` `OUTPATH:`). Project root is found by `gui/project_root.py` (`PROJECT_ROOT` env, cwd/parents) and falls back to clear error if missing.

## Environment / Secret Names Quick Index

For full descriptions and requirements, see `AGENTS.md`.

- **Worker public vars:** `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_BRANCH`.
- **Worker secrets:** `BOT_TOKEN`, `BALE_BOT_TOKEN`, `ADMIN_CHAT_ID`, `GITHUB_TOKEN`.
- **Scraper env:** `BOT_TOKEN`, `MY_CHAT_ID`, `BALE_BOT_TOKEN`, `BALE_CHAT_ID`, `AES_SECRET`, `TARGET_CHANNELS`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_KV_NAMESPACE_ID`.
- **Downloader env:** `DOWNLOAD_URL`, `USER_CHAT_ID`, `PROGRESS_MSG_ID`, `PLATFORM`, `AES_SECRET`, `BOT_TOKEN`, `BALE_BOT_TOKEN`, `BALE_STORAGE_CHANNEL_ID`, `TELEGRAM_STORAGE_CHANNEL_ID`, `CHUNK_SIZE_MB`, `GITHUB_TOKEN`, `GITHUB_RUN_ID` (automatic).
- **Manager env:** `ACTION`, `CONFIG_KEY`, `CONFIG_VALUE`, `WORKER_TYPE`, `WORKER_PAYLOAD`, `NEW_REPO_NAME`, `CHANNEL_NAME`, `MESSAGE_LIMIT`, `ADMIN_CHAT_ID`, `PLATFORM`, `AES_SECRET`, `BALE_BOT_TOKEN`, `BOT_TOKEN`, `GITHUB_TOKEN`, `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`.
- **CLI env:** `PROJECT_ROOT`, `AES_SECRET`, `SELF_BASE_URL`, `NO_PAUSE`.
- **Removed/stale names (do not use):** `GITHUB_WORKFLOW`, `START_REPLY_TEXT`, `LAST_IDS` Wrangler KV binding, `data/last_ids.json`, `last_ids` inside `data/data.json`.
