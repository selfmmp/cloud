# GitHub Actions + Cloudflare Worker Setup Guide

This project has **one unified Cloudflare Worker** and three GitHub Actions workflows:

1. **Unified Worker** (`src/worker.js`, `wrangler.jsonc`) — handles both Telegram and Bale webhooks, admin commands/callbacks, and workflow dispatch/cancel. The platform is selected by the query parameter on the webhook URL:
   - Telegram: `https://<worker-url>/?platform=telegram`
   - Bale: `https://<worker-url>/?platform=bale`
   It also owns a single cron trigger (`*/30 * * * *`) that dispatches `scrape.yml` every 30 minutes.
2. **GitHub Actions** (`.github/workflows/`):
   - `scrape.yml` — scrapes target channels, sends encrypted `.msg` archives to Telegram and/or Bale depending on `telegram_enabled` / `bale_enabled`, stores last message IDs in Cloudflare KV (`LAST_IDS`). It does not commit state files to git.
   - `downloader.yml` — downloads a direct URL or clones a Git repository, splits/encrypts into chunks, uploads every part to the Bale storage channel, and sends an encrypted `.self` manifest to the platform that requested the download.
   - `manage.yml` — updates encrypted `data/data.json`, lists/scrapes channels, deploys the unified Worker, creates repo backups, and creates GitHub repositories.

See [`AGENTS.md`](./AGENTS.md) for the full environment/secret reference and [`COMMANDS.md`](./COMMANDS.md) for every bot command, callback, workflow input, and CLI command.

## 1. Prerequisites and Install

- Node.js 20+ and npm.
- A Cloudflare account with Workers enabled.
- A GitHub repository hosting this project (public or private).
- Bot tokens for Telegram (`@BotFather`) and/or Bale BotFather.
- Install dependencies from the project root:

```bash
npm install
```

## 2. Create GitHub Tokens

### Worker dispatch/cancel token
The Worker calls GitHub REST API to dispatch/cancel workflows. Create a fine-grained or classic personal access token with access to this repository and **Actions: write** (plus repository contents/workflow access as needed; classic scope `repo` + `workflow` works):

- Used as Worker secret `GITHUB_TOKEN` on the unified Worker.
- Used in `manage.yml` for pushing `data/data.json` and creating repositories; the workflow falls back to the built-in `github.token` (`secrets.GITHUB_TOKEN || github.token`). Either configure a repo secret `GITHUB_TOKEN` with write permission, or rely on `permissions: contents: write` with the built-in token. Creating a repository requires a PAT with repository creation scope.
- Used in `downloader.yml` for cloning private repositories (falls back to built-in token).

### Cloudflare API token
Create a Cloudflare API token with permission to deploy Workers and edit Workers KV:
- Account: Workers Scripts Edit, Workers KV Storage Edit (and Account Settings Read if required by Wrangler).
- Save the token as `CLOUDFLARE_API_TOKEN` in GitHub Actions secrets.
- Save your Cloudflare Account ID as `CLOUDFLARE_ACCOUNT_ID`.

## 3. Create Cloudflare KV Namespace

Scraper state (`LAST_IDS`) is stored in Cloudflare KV, not in git:

```bash
npx wrangler kv namespace create BOT_STATE
```

Copy the namespace ID from the output and add it as the GitHub Actions secret `CLOUDFLARE_KV_NAMESPACE_ID`. No KV binding is needed in `wrangler.jsonc`; `scripts/scrape.js` accesses KV through the Cloudflare REST API with `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_KV_NAMESPACE_ID`.

## 4. Configure Public Worker Variables

Edit the `vars` block in `wrangler.jsonc` to point at the GitHub repository that hosts the workflows:

```jsonc
"vars": {
  "GITHUB_OWNER": "selfmmp",
  "GITHUB_REPO": "cloud",
  "GITHUB_BRANCH": "main"
}
```

- `GITHUB_OWNER` / `GITHUB_REPO`: repository used for `workflow_dispatch` and run cancel.
- `GITHUB_BRANCH`: ref for dispatched workflows (usually `main`).
- Only public, non-secret values belong here. `GITHUB_WORKFLOW`, `START_REPLY_TEXT`, and old KV bindings were removed.
- The unified Worker owns the cron trigger in `wrangler.jsonc` (`"crons": ["*/30 * * * *"]`).

## 5. Set Worker Secrets in Cloudflare

Set these with Wrangler on the single `wrangler.jsonc` Worker:

```bash
npx wrangler secret put BOT_TOKEN --config wrangler.jsonc
npx wrangler secret put BALE_BOT_TOKEN --config wrangler.jsonc
npx wrangler secret put ADMIN_CHAT_ID_TELEGRAM --config wrangler.jsonc
npx wrangler secret put ADMIN_CHAT_ID_BALE --config wrangler.jsonc
npx wrangler secret put GITHUB_TOKEN --config wrangler.jsonc
```

- `BOT_TOKEN`: Telegram bot token. `BALE_BOT_TOKEN`: Bale bot token; required for Bale webhook use and for downloader chunk uploads even when the request came from Telegram. Worker Bale webhook messaging falls back to `BOT_TOKEN` only if `BALE_BOT_TOKEN` is unset, but downloader storage does not.
- `ADMIN_CHAT_ID_TELEGRAM` / `ADMIN_CHAT_ID_BALE`: numeric chat IDs allowed to operate the bot for that platform and receive its manager output. Telegram and Bale chat IDs are different, so configure each one. An optional legacy `ADMIN_CHAT_ID` is used as a fallback only when the platform-specific secret is unset.
- If one platform's token or admin chat ID is missing, its webhook requests will not be authorized/answered; set the values for every platform you use.
- For local `wrangler dev`, copy `.dev.vars.example` to ignored `.dev.vars` and fill in local values.

## 6. Configure GitHub Actions Secrets and Variables

Repository **Settings -> Secrets and variables -> Actions**:

### Repository Secrets

| Secret | Used by | Description |
| --- | --- | --- |
| `BOT_TOKEN` | `scrape.yml`, `manage.yml`, `downloader.yml` | Telegram bot token. |
| `BALE_BOT_TOKEN` | `scrape.yml`, `manage.yml`, `downloader.yml` | Bale bot token. |
| `MY_CHAT_ID` | `scrape.yml` | Telegram destination chat ID for scraped archives. |
| `BALE_CHAT_ID` | `scrape.yml` | Bale destination chat ID for scraped archives. |
| `AES_SECRET` | all three workflows | Shared AES secret for `data/data.json`, command validation, `.msg`/`.self` files, and CLI. Keep stable and secret. |
| `TARGET_CHANNELS` | `scrape.yml` | Optional comma-separated fallback target channels when `data/data.json` has no `target_channels`. |
| `CLOUDFLARE_API_TOKEN` | `scrape.yml`, `manage.yml` | Cloudflare API token (KV + Workers deploy). |
| `CLOUDFLARE_ACCOUNT_ID` | `scrape.yml`, `manage.yml` | Cloudflare account ID. |
| `CLOUDFLARE_KV_NAMESPACE_ID` | `scrape.yml` | KV namespace ID for key `LAST_IDS`. |
| `BALE_STORAGE_CHANNEL_ID` | `downloader.yml` | Bale channel ID for encrypted chunks (fallback: `data.json` `bale_storage_channel_id`). |
| `GITHUB_TOKEN` (optional) | `manage.yml`, `downloader.yml` | Optional PAT override. Required for `create_repo` (repo creation scope); also useful for private clone or push if the built-in token is insufficient. |

### Repository Variables

| Variable | Used by | Description |
| --- | --- | --- |
| `CHUNK_SIZE_MB` (optional) | `downloader.yml` | Chunk size in MB; overrides `data.json` `chunk_size_mb` (default 20, hard-capped at 40 MB). |

`ADMIN_CHAT_ID_TELEGRAM` / `ADMIN_CHAT_ID_BALE` are Cloudflare Worker secrets. For `manage.yml`, the Worker dispatches the selected admin chat ID as the workflow input `admin_chat_id`; `worker_manager.js` reads it as `ADMIN_CHAT_ID` for notifications. If dispatching `manage.yml` manually, provide `admin_chat_id` in the inputs so the manager can notify you.

The downloader does not need a `TELEGRAM_STORAGE_CHANNEL_ID` GitHub secret. `BALE_STORAGE_CHANNEL_ID` and `BALE_BOT_TOKEN` are required for storing all chunks, including Telegram-requested downloads; the originating platform's bot token is used only for progress messages and delivering the `.self` manifest.

### Repository Permissions

- In **Settings -> Actions -> General -> Workflow permissions**, allow read/write permissions (or ensure `manage.yml`'s `permissions: contents: write` works with repository settings) so the manager can commit and push `data/data.json` changes.
- `scrape.yml` and `downloader.yml` only use `contents: read` and do not commit/push.

## 7. Deploy the Worker and Configure Webhooks

Deploy the unified Worker:

```bash
npm run deploy
```

Or update and deploy everything (`npm run ship` pulls/pushes `main` first):

```bash
npm run ship
```

Set both webhooks to the **same Worker URL**, using the platform query parameter:

**Telegram:**
```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<worker-url>/?platform=telegram"
```

**Bale:**
```bash
curl -F "url=https://<worker-url>/?platform=bale" "https://tapi.bale.ai/bot<BALE_BOT_TOKEN>/setWebhook"
```

Important migration notes if you previously deployed two separate Workers:

- Keep only the unified Worker (`self-telegram-bot`) and delete the old Bale Worker (`npx wrangler delete --name self-bale-bot`) so it cannot keep firing a duplicate cron trigger.
- Re-register both webhooks as shown above so both point at the unified Worker with the correct `?platform=` parameter.
- Set both `ADMIN_CHAT_ID_TELEGRAM` and `ADMIN_CHAT_ID_BALE` on the unified Worker (or keep one shared `ADMIN_CHAT_ID` only if both platforms use the same ID).
- The unified Worker owns the 30-minute cron; no separate Telegram/Bale Worker deployment exists anymore.

## 8. First Run Verification

1. Send `/start` to the Telegram or Bale bot from the admin chat -> main inline menu appears.
2. Send `/check` or `/scrape` (exact text) -> Worker dispatches `scrape.yml`; bot replies `✅ OK` or `🔴 Error`.
3. Open the repository's **Actions** tab to verify `scrape.yml` runs. It sends to Telegram and/or Bale according to `telegram_enabled` / `bale_enabled` in `data/data.json`.
4. For local HTTP trigger testing: `GET https://<worker-url>/trigger` or `/scrape` returns JSON dispatch result. A POST without `?platform=telegram|bale` must return HTTP 400.
5. Send `/channels` or use settings menu `📋 List` -> manager returns encrypted channel list; decrypt with CLI (`npm run decrypt -- "<aes:...>"` or CLI decrypt menu) using `AES_SECRET`.
6. Send a direct URL or `/repo <url>` -> downloader workflow sends progress and the `.self` manifest to the platform that received the request, while storing chunks only in Bale.

## 9. Data Configuration and Crypto Management

`data/data.json` is tracked in this repository and contains **AES-encrypted production configuration**:

- Keys: `workflow_enabled`, `telegram_enabled`, `bale_enabled`, `encryption_enabled`, `chunk_size_mb`, `bale_storage_channel_id`, `telegram_storage_channel_id`, `target_channels`.
- Last message IDs are **not** in `data.json`; they live in Cloudflare KV key `LAST_IDS`.
- Use the shared `AES_SECRET` to inspect/update it locally:

```bash
AES_SECRET="your-secret" npm run data:show
AES_SECRET="your-secret" npm run data:decrypt
AES_SECRET="your-secret" npm run data:encrypt
AES_SECRET="your-secret" node scripts/manage_data.js set workflow_enabled false
```

- In production, change protected config via bot commands (`/chunk`, `/storage`, `/telegram`, `/bale`, `/workflow`, channel commands) generated with timestamped encryption. `/storage` configures the Bale storage channel used for chunks from both platforms. The manager enforces AES + timestamp anti-replay (max 5-minute drift) and pushes `data/data.json` back to `main`.
- Never commit `.dev.vars`, `launcher.sh`, or plaintext tokens. Do not overwrite encrypted `data/data.json` without the real `AES_SECRET`.

## 10. Local Development and Tests

```bash
cp .dev.vars.example .dev.vars   # fill local secrets; ignored by git
npm run dev                      # unified Worker
npm test
```

- `npm test` runs the Node test suite in `test/scraper.test.mjs` (offline/mocked network).
- Use `node --check` on modified JS files.
- `.dev.vars.example` lists all local secrets and notes workflow-only variables that do not belong in Wrangler configs. Use `?platform=telegram` or `?platform=bale` in test webhook URLs.

## 11. CLI Setup (Separate Repository)

The CLI is maintained in a separate git repository at `/mnt/Archive/Apps/0-LINUX/cloudflare-bot-cli` and symlinked as `cli/` in this project. Copy `launcher.sh.example` to ignored `launcher.sh`, set `PROJECT_ROOT` to this repository, `AES_SECRET`, and `SELF_BASE_URL` to the Bale file endpoint `https://tapi.bale.ai/file/bot<BALE_BOT_TOKEN>`, then run:

```bash
./cli/launcher.sh          # launches the PyQt5 GUI
./cli/app.sh               # interactive terminal menu
./cli/app.sh path/to/file.self
```

- `PROJECT_ROOT` tells `app.sh`/GUI where the project's `scripts/crypto.js` and `.dev.vars` are. It can also be auto-detected from the working directory.
- Set `SELF_BASE_URL` in `launcher.sh` to `https://tapi.bale.ai/file/bot<BALE_BOT_TOKEN>` so the CLI retrieves chunk `file_id`s from Bale for manifests delivered through either Telegram or Bale. The Bale bot must be able to access its storage channel.
- Keep `launcher.sh` local and ignored; do not commit secrets.
- Repository tools in both the CLI menu and GUI now expose a single `Deploy Worker` action (`npm run deploy`) plus `Deploy Worker (ship)` (`npm run ship`).
- See `COMMANDS.md` for CLI menus and GUI pages. When bot commands or CLI behavior change, update the CLI repository and both docs.

## 12. Removed/Legacy Items

The following are obsolete and must not be reintroduced:

- Separate `src/index.js` / `src/bale.js` workers and `wrangler.bale.jsonc`.
- `deploy:telegram` / `deploy:bale` / `dev:telegram` / `dev:bale` npm scripts (use `deploy` / `dev` / `ship`).
- `GITHUB_WORKFLOW` and `START_REPLY_TEXT` Worker variables.
- `LAST_IDS` KV binding in Wrangler configs (KV is accessed via REST env vars).
- `data/last_ids.json`, `last_ids` inside `data/data.json` or `data/data.json.example`.
- Old `BOT_COMMANDS.md` (replaced by `COMMANDS.md`) and duplicate `WORKERS.md`.
- `worker_type` input on `manage.yml` (the unified Worker always deploys `wrangler.jsonc`).
- Separate cron triggers on multiple Workers (only the unified Worker has the 30-minute cron).
