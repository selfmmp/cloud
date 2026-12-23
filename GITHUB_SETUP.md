# GitHub Actions + Cloudflare Workers Setup Guide

This project has two Cloudflare Workers and three GitHub Actions workflows:

1. **Telegram Worker** (`src/index.js`, `wrangler.jsonc`) — receives Telegram webhook updates, handles admin commands/callbacks, dispatches workflows. It has **no cron trigger**.
2. **Bale Worker** (`src/bale.js`, `wrangler.bale.jsonc`) — same management/downloader features for Bale plus a cron trigger (`*/30 * * * *`) that dispatches `scrape.yml` every 30 minutes.
3. **GitHub Actions** (`.github/workflows/`):
   - `scrape.yml` — scrapes target channels, sends encrypted `.msg` archives to Telegram and/or Bale, stores last message IDs in Cloudflare KV (`LAST_IDS`). It no longer commits state files to git.
   - `downloader.yml` — downloads a direct URL or clones a Git repository, splits/encrypts into chunks, uploads parts to the selected storage channel (Bale or Telegram), and sends an encrypted `.self` manifest.
   - `manage.yml` — updates encrypted `data/data.json`, lists/scrapes channels, deploys Workers, creates repo backups, and creates GitHub repositories.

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
The Workers call GitHub REST API to dispatch/cancel workflows. Create a fine-grained or classic personal access token with access to this repository and **Actions: write** (plus repository contents/workflow access as needed; classic scope `repo` + `workflow` works):

- Used as Worker secret `GITHUB_TOKEN` on both Workers.
- Used in `manage.yml` for pushing `data/data.json` and creating repositories; the workflow falls back to the built-in `github.token` (`secrets.GITHUB_TOKEN || github.token`). Either configure a repo secret `GITHUB_TOKEN` with write permission, or rely on `permissions: contents: write` with the built-in token.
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

Copy the namespace ID from the output and add it as GitHub Actions secret `CLOUDFLARE_KV_NAMESPACE_ID`. No KV binding is needed in `wrangler.jsonc` or `wrangler.bale.jsonc`; `scripts/scrape.js` accesses KV through the Cloudflare REST API with `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, and `CLOUDFLARE_KV_NAMESPACE_ID`.

## 4. Configure Public Worker Variables

Edit the `vars` block in both `wrangler.jsonc` and `wrangler.bale.jsonc` to point at the GitHub repository that hosts the workflows:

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
- Bale Worker owns the cron trigger in `wrangler.bale.jsonc` (`"crons": ["*/30 * * * *"]`). Telegram Worker has no cron.

## 5. Set Worker Secrets in Cloudflare

Set these with Wrangler for the matching Worker config:

### Telegram Worker (`wrangler.jsonc`)

```bash
npx wrangler secret put BOT_TOKEN --config wrangler.jsonc
npx wrangler secret put ADMIN_CHAT_ID --config wrangler.jsonc
npx wrangler secret put GITHUB_TOKEN --config wrangler.jsonc
```

### Bale Worker (`wrangler.bale.jsonc`)

```bash
npx wrangler secret put BALE_BOT_TOKEN --config wrangler.bale.jsonc
npx wrangler secret put ADMIN_CHAT_ID --config wrangler.bale.jsonc
npx wrangler secret put GITHUB_TOKEN --config wrangler.bale.jsonc
```

- `ADMIN_CHAT_ID` is the numeric chat ID permitted to operate the bot and receive manager output.
- Bale Worker uses `BALE_BOT_TOKEN`; it falls back to `BOT_TOKEN` only if `BALE_BOT_TOKEN` is unset (not normally set on the Bale Worker).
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
| `TELEGRAM_STORAGE_CHANNEL_ID` | `downloader.yml` | Telegram channel ID for encrypted chunks (fallback: `data.json` `telegram_storage_channel_id`). |
| `GITHUB_TOKEN` (optional) | `manage.yml`, `downloader.yml` | Optional PAT override. Required for `create_repo` (repo creation scope); also useful for private clone or push if the built-in token is insufficient. |

### Repository Variables

| Variable | Used by | Description |
| --- | --- | --- |
| `CHUNK_SIZE_MB` (optional) | `downloader.yml` | Chunk size in MB; overrides `data.json` `chunk_size_mb` (default 20, hard-capped at 40 MB). |

`ADMIN_CHAT_ID` is configured as a Cloudflare Worker secret. For `manage.yml`, the Worker dispatches the admin chat ID as the workflow input `admin_chat_id`; `worker_manager.js` reads it as `ADMIN_CHAT_ID` for notifications. If dispatching `manage.yml` manually, provide `admin_chat_id` in the inputs so the manager can notify you.

### Repository Permissions

- In **Settings -> Actions -> General -> Workflow permissions**, allow read/write permissions (or ensure `manage.yml`'s `permissions: contents: write` works with repository settings) so the manager can commit and push `data/data.json` changes.
- `scrape.yml` only uses `contents: read` and does not commit/push.

## 7. Deploy Workers and Configure Webhooks

Deploy both Workers:

```bash
npm run deploy:telegram
npm run deploy:bale
```

Or update and deploy everything (`npm run ship` pulls/pushes `main` first):

```bash
npm run ship
```

Set the webhooks after deployment (replace tokens and Worker URLs):

**Telegram:**
```bash
curl "https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=https://<telegram-worker-url>/"
```

**Bale:**
```bash
curl -F "url=https://<bale-worker-url>/" "https://tapi.bale.ai/bot<BALE_BOT_TOKEN>/setWebhook"
```

Note: Telegram Worker has no cron. Redeploy it with `npm run deploy:telegram` if an older deployment still has a cron trigger; Bale Worker drives the 30-minute schedule.

## 8. First Run Verification

1. Send `/start` to the Telegram or Bale bot from the admin chat -> main inline menu appears.
2. Send `/check` or `/scrape` (exact text) -> Worker dispatches `scrape.yml`; bot replies `✅ OK` or `🔴 Error`.
3. Open the repository's **Actions** tab to verify `scrape.yml` runs.
4. For local HTTP trigger testing: `GET https://<worker-url>/trigger` or `/scrape` returns JSON dispatch result.
5. Send `/channels` or use settings menu `📋 List` -> manager returns encrypted channel list; decrypt with CLI (`npm run decrypt -- "<aes:...>"` or CLI decrypt menu) using `AES_SECRET`.
6. Send a direct URL or `/repo <url>` -> downloader workflow processes it and sends an encrypted `.self` manifest; `/channels`/bot settings work similarly.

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

- In production, change protected config via bot commands (`/chunk`, `/storage`, `/telegram`, `/bale`, `/workflow`, channel commands) generated with timestamped encryption. The manager enforces AES + timestamp anti-replay (max 5-minute drift) and pushes `data/data.json` back to `main`.
- Never commit `.dev.vars`, `launcher.sh`, or plaintext tokens. Do not overwrite encrypted `data/data.json` without the real `AES_SECRET`.

## 10. Local Development and Tests

```bash
cp .dev.vars.example .dev.vars   # fill local secrets; ignored by git
npm run dev:telegram
npm run dev:bale
npm test
```

- `npm test` runs the Node test suite in `test/scraper.test.mjs` (offline/mocked network).
- Use `node --check` on modified JS files.
- `.dev.vars.example` lists all local secrets and notes workflow-only variables that do not belong in Wrangler configs.

## 11. CLI Setup (Separate Repository)

The CLI is maintained in a separate git repository at `/mnt/Archive/Apps/0-LINUX/cloudflare-bot-cli` and symlinked as `cli/` in this project. Copy `launcher.sh.example` to ignored `launcher.sh`, set `PROJECT_ROOT` to this repository, `AES_SECRET`, and optionally `SELF_BASE_URL` (base URL for downloading `.self` parts; include the bot file endpoint as needed), then run:

```bash
./cli/launcher.sh          # launches the PyQt5 GUI
./cli/app.sh               # interactive terminal menu
./cli/app.sh path/to/file.self
```

- `PROJECT_ROOT` tells `app.sh`/GUI where the project's `scripts/crypto.js` and `.dev.vars` are. It can also be auto-detected from the working directory.
- Keep `launcher.sh` local and ignored; do not commit secrets.
- See `COMMANDS.md` for CLI menus and GUI pages. When bot commands or CLI behavior change, update the CLI repository and both docs.

## 12. Removed/Legacy Items

The following are obsolete and must not be reintroduced:

- `GITHUB_WORKFLOW` and `START_REPLY_TEXT` Worker variables.
- `LAST_IDS` KV binding in Wrangler configs (KV is accessed via REST env vars).
- `data/last_ids.json`, `last_ids` inside `data/data.json` or `data/data.json.example`.
- Old `BOT_COMMANDS.md` (replaced by `COMMANDS.md`) and duplicate `WORKERS.md`.
- Cron trigger on the Telegram Worker (only Bale Worker has cron).
