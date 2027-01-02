/**
 * Unified Cloudflare Worker for Telegram and Bale.
 */

async function dispatchGitHubWorkflow(env, workflowName, inputs = {}) {
	const owner = env.GITHUB_OWNER;
	const repo = env.GITHUB_REPO;
	const branch = env.GITHUB_BRANCH || "main";
	const token = env.GITHUB_TOKEN;
	if (!token || !owner || !repo) {
		console.error("GitHub configuration is incomplete.");
		return { success: false, error: "GitHub configuration is incomplete." };
	}
	const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowName}/dispatches`;
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				"Accept": "application/vnd.github+json",
				"Authorization": `Bearer ${token}`,
				"User-Agent": "Cloudflare-Bot-Worker",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ ref: branch, inputs }),
		});
		if (res.status === 204) return { success: true, status: 204 };
		return { success: false, status: res.status, error: await res.text() };
	} catch (err) {
		return { success: false, error: err.message };
	}
}

async function cancelGitHubWorkflow(env, runId) {
	const owner = env.GITHUB_OWNER, repo = env.GITHUB_REPO, token = env.GITHUB_TOKEN;
	if (!token || !owner || !repo) return { success: false, error: "GitHub configuration is incomplete." };
	if (!runId) return { success: false, error: "Run ID is missing." };
	const url = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/cancel`;
	try {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				"Accept": "application/vnd.github+json",
				"Authorization": `Bearer ${token}`,
				"User-Agent": "Cloudflare-Bot-Worker",
				"Content-Type": "application/json",
			},
		});
		if (res.status === 202 || res.status === 204) return { success: true, status: res.status };
		return { success: false, status: res.status, error: await res.text() };
	} catch (err) {
		return { success: false, error: err.message };
	}
}

function resolvePlatformConfig(env, platform) {
	if (platform === "telegram") {
		return {
			platform: "telegram",
			apiBase: "https://api.telegram.org",
			botToken: env.BOT_TOKEN,
			adminChatId: env.ADMIN_CHAT_ID_TELEGRAM || env.ADMIN_CHAT_ID,
		};
	}
	if (platform === "bale") {
		return {
			platform: "bale",
			apiBase: "https://tapi.bale.ai",
			botToken: env.BALE_BOT_TOKEN || env.BOT_TOKEN,
			adminChatId: env.ADMIN_CHAT_ID_BALE || env.ADMIN_CHAT_ID,
		};
	}
	return null;
}

async function sendMessage(cfg, chatId, text, replyMarkup = null) {
	if (!cfg.botToken || !chatId) return null;
	const payload = { chat_id: chatId, text };
	if (replyMarkup) payload.reply_markup = replyMarkup;
	try {
		const res = await fetch(`${cfg.apiBase}/bot${cfg.botToken}/sendMessage`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		return await res.json();
	} catch (err) {
		console.error(`Error sending ${cfg.platform} message:`, err);
		return null;
	}
}

async function sendDocument(cfg, chatId, buffer, filename, caption = null) {
	if (!cfg.botToken || !chatId) return null;
	try {
		const formData = new FormData();
		formData.append("chat_id", chatId);
		if (caption) formData.append("caption", caption);
		formData.append("document", new Blob([buffer], { type: "application/octet-stream" }), filename);
		const res = await fetch(`${cfg.apiBase}/bot${cfg.botToken}/sendDocument`, {
			method: "POST",
			body: formData,
		});
		return await res.json();
	} catch (err) {
		console.error(`Error sending doc via ${cfg.platform}:`, err);
		return null;
	}
}

async function editMessage(cfg, chatId, messageId, text, replyMarkup = null) {
	if (!cfg.botToken || !chatId || !messageId) return null;
	const payload = { chat_id: chatId, message_id: messageId, text };
	if (replyMarkup) payload.reply_markup = replyMarkup;
	try {
		const res = await fetch(`${cfg.apiBase}/bot${cfg.botToken}/editMessageText`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		return await res.json();
	} catch (err) {
		console.error(`Error editing ${cfg.platform} message:`, err);
		return null;
	}
}

async function answerCallbackQuery(cfg, callbackQueryId, text = "") {
	if (!cfg.botToken || !callbackQueryId) return;
	try {
		await fetch(`${cfg.apiBase}/bot${cfg.botToken}/answerCallbackQuery`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
		});
	} catch (err) {
		console.error(`Error answering ${cfg.platform} callback query:`, err);
	}
}

async function getFileInfo(cfg, fileId) {
	if (!cfg.botToken || !fileId) return { ok: false, error: "missing_file_id" };
	try {
		const res = await fetch(`${cfg.apiBase}/bot${cfg.botToken}/getFile`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ file_id: fileId }),
		});
		const data = await res.json();
		if (!data.ok || !data.result || !data.result.file_path) {
			return { ok: false, error: data.description || "getFile_failed" };
		}
		return { ok: true, file_path: data.result.file_path };
	} catch (err) {
		return { ok: false, error: err.message };
	}
}

async function downloadFileBuffer(cfg, filePath) {
	if (!cfg.botToken || !filePath) return null;
	const url = `${cfg.apiBase}/file/bot${cfg.botToken}/${filePath}`;
	try {
		const res = await fetch(url);
		if (!res.ok) return null;
		return Buffer.from(await res.arrayBuffer());
	} catch {
		return null;
	}
}

function isEncryptedToken(val) {
	if (!val) return false;
	const s = String(val).trim();
	return s.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(s) && s.length % 2 === 0);
}

function isAdmin(cfg, chatId) {
	return Boolean(cfg.adminChatId) && String(chatId) === String(cfg.adminChatId);
}

function getUi(platform) {
	const persian = false;
	return {
		mainCaption: persian ? "🎛 منوی اصلی مدیریت:" : "🎛 Control Panel:",
		settingsCaption: persian ? "⚙️ تنظیمات:" : "⚙️ Settings:",
		workersCaption: persian ? "☁️ Workers:" : "☁️ Worker Management:",
		githubCaption: persian ? "🐙 GitHub:" : "🐙 Repository Management:",
		downloaderHelp: "📥 Send a direct URL or a GitHub repository link to start a download.",
		unauthorizedCallback: "⚠️ شما دسترسی ادمین ندارید.",
		back: persian ? "⬅️ بازگشت" : "⬅️ Back",
		channelCommands:
		"📡 Commands:\n`/channels`\n`/add_channel <aes:...>`\n`/del_channel <aes:...>`\n`/set_channels <aes:...>`\n`/scrap <aes:...> [N]`",
		repoDownloadPrompt: "🐙 **Download GitHub repo:**\n\nSend repo URL (plain or encrypted).",
		repoCreatePrompt: "➕ **Create new GitHub repo:**\n\nSend repo name in chat.\nExample: `my-worker-bot` or `/newrepo my-worker-bot`",
		configPrompts: {
			"cfg:prompt_telegram": "📱 Telegram Switch (protected):\nSend: `/telegram <aes:...>`",
			"cfg:toggle_tg": "📱 Telegram Switch (protected):\nSend: `/telegram <aes:...>`",
			"cfg:prompt_bale": "💬 Bale Switch (protected):\nSend: `/bale <aes:...>`",
			"cfg:toggle_bale": "💬 Bale Switch (protected):\nSend: `/bale <aes:...>`",
			"cfg:prompt_workflow": "⏸️ Scraper Switch (protected):\nSend: `/workflow <aes:...>`",
			"cfg:toggle_workflow": "⏸️ Scraper Switch (protected):\nSend: `/workflow <aes:...>`",
			"cfg:prompt_chunk_size": "📦 Chunk Size (protected):\nSend: `/chunk <aes:...>`",
			"cfg:prompt_storage_channel": "📢 Bale storage channel for downloader chunks (protected):\nSend: `/storage <aes:...>`",
		},
		labels: {
			settings: persian ? "⚙️ تنظیمات سیستم" : "⚙️ System Settings",
			workers: persian ? "☁️ مدیریت ورکرها" : "☁️ Manage Workers",
			github: persian ? "🐙 مدیریت ریپو و گیت‌هاب" : "🐙 GitHub & Repo",
			scrapeNow: persian ? "🚀 اسکرپ دستی کانال‌ها" : "🚀 Scrape Channels Now",
			downloaderHelp: persian ? "📥 راهنمای دانلودر" : "📥 Stream Downloader Guide",
			telegram: persian ? "📱 سوییچ تلگرام" : "📱 Telegram",
			bale: persian ? "💬 سوییچ بله" : "💬 Bale",
			workflow: persian ? "⏸️ سوییچ اسکرپر" : "⏸️ Scraper",
			chunk: persian ? "📦 حجم پارت" : "📦 Chunk Size",
			storage: persian ? "📢 کانال ذخیره‌سازی" : "📢 Storage Channel",
			channels: persian ? "📡 کانال‌های هدف" : "📡 Target Channels",
			deployWorker: persian ? "🔄 Deploy Worker" : "🔄 Deploy Worker",
			downloadRepo: persian ? "📥 Download Repo" : "🐙 Download Repo (Direct/Encrypted)",
			backupRepo: persian ? "📦 Backup Repo" : "📦 Encrypted Repo Backup",
			createRepo: persian ? "➕ Create Repo" : "➕ Create New Repo",
			list: "📋 List",
		},
	};
}

function getMainAdminKeyboard(platform) {
	const { labels } = getUi(platform);
	return {
		inline_keyboard: [
			[
				{ text: labels.settings, callback_data: "menu:settings" },
				{ text: labels.workers, callback_data: "menu:workers" },
			],
			[
				{ text: labels.github, callback_data: "menu:github" },
				{ text: labels.scrapeNow, callback_data: "action:scrape_now" },
			],
			[{ text: labels.downloaderHelp, callback_data: "menu:downloader_help" }],
		],
	};
}

function getSettingsKeyboard(platform) {
	const { labels, back } = getUi(platform);
	return {
		inline_keyboard: [
			[
				{ text: labels.telegram, callback_data: "cfg:prompt_telegram" },
				{ text: labels.bale, callback_data: "cfg:prompt_bale" },
			],
			[
				{ text: labels.workflow, callback_data: "cfg:prompt_workflow" },
				{ text: labels.chunk, callback_data: "cfg:prompt_chunk_size" },
			],
			[
				{ text: labels.storage, callback_data: "cfg:prompt_storage_channel" },
				{ text: labels.channels, callback_data: "cfg:prompt_channels" },
			],
			[{ text: back, callback_data: "menu:main" }],
		],
	};
}

function getWorkersKeyboard(platform) {
	const { labels, back } = getUi(platform);
	return {
		inline_keyboard: [
			[{ text: labels.deployWorker, callback_data: "cf:deploy_worker" }],
			[{ text: back, callback_data: "menu:main" }],
		],
	};
}

function getGitHubKeyboard(platform) {
	const { labels, back } = getUi(platform);
	return {
		inline_keyboard: [
			[{ text: labels.downloadRepo, callback_data: "gh:prompt_download_repo" }],
			[
				{ text: labels.backupRepo, callback_data: "gh:backup_repo" },
				{ text: labels.createRepo, callback_data: "gh:prompt_create_repo" },
			],
			[{ text: back, callback_data: "menu:main" }],
		],
	};
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		if (url.pathname === "/trigger" || url.pathname === "/scrape") {
			const result = await dispatchGitHubWorkflow(env, "scrape.yml");
			return new Response(JSON.stringify(result, null, 2), {
				headers: { "Content-Type": "application/json; charset=utf-8" },
				status: result.success ? 200 : 500,
			});
		}

		if (request.method !== "POST") {
			return new Response(
				"Bot Worker is active. Send webhook updates to this URL with ?platform=telegram or ?platform=bale.",
				{ status: 200 }
			);
		}

		const platform = (url.searchParams.get("platform") || "").trim().toLowerCase();
		const cfg = resolvePlatformConfig(env, platform);
		if (!cfg) {
			return new Response(
				"Missing or invalid platform query parameter. Use ?platform=telegram or ?platform=bale.",
				{ status: 400 }
			);
		}
		if (!cfg.botToken) {
			console.error(`Bot token is not configured for platform "${platform}".`);
			return new Response("OK", { status: 200 });
		}

		let update;
		try {
			update = await request.json();
		} catch {
			return new Response("Bad Request", { status: 400 });
		}

		const ui = getUi(platform);

		if (update.callback_query) {
			const cq = update.callback_query;
			const data = cq.data || "";
			const fromChatId = cq.message?.chat?.id;
			const messageId = cq.message?.message_id;

			if (!isAdmin(cfg, fromChatId)) {
				if (platform === "telegram") {
					ctx.waitUntil(answerCallbackQuery(cfg, cq.id, ui.unauthorizedCallback));
				}
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:main") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id);
					await editMessage(cfg, fromChatId, messageId, ui.mainCaption, getMainAdminKeyboard(platform));
				})());
				return new Response("OK", { status: 200 });
			}

			if (data.startsWith("dlcancel:")) {
				const runId = data.slice("dlcancel:".length);
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id, "🚫 Cancelling download...");
					const result = await cancelGitHubWorkflow(env, runId);
					const statusText = result.success
					? "🚫 Cancel request registered. The download will stop."
					: `⚠️ Failed to cancel download: ${result.error || "unknown error"}`;
					await editMessage(cfg, fromChatId, messageId, statusText);
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "action:scrape_now") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id, "✅ OK");
					await dispatchGitHubWorkflow(env, "scrape.yml");
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "action:list_channels") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "list_channels",
						admin_chat_id: String(fromChatId),
												 platform,
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:settings") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id);
					await editMessage(cfg, fromChatId, messageId, ui.settingsCaption, getSettingsKeyboard(platform));
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:workers") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id);
					await editMessage(cfg, fromChatId, messageId, ui.workersCaption, getWorkersKeyboard(platform));
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:github") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id);
					await editMessage(cfg, fromChatId, messageId, ui.githubCaption, getGitHubKeyboard(platform));
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:downloader_help") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id);
					await editMessage(cfg, fromChatId, messageId, ui.downloaderHelp, {
						inline_keyboard: [[{ text: ui.back, callback_data: "menu:main" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (Object.prototype.hasOwnProperty.call(ui.configPrompts, data)) {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id, "🔐 Encrypted value required");
					await editMessage(cfg, fromChatId, messageId, ui.configPrompts[data], {
						inline_keyboard: [[{ text: ui.back, callback_data: "menu:settings" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "cfg:prompt_channels") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id);
					await editMessage(cfg, fromChatId, messageId, ui.channelCommands, {
						inline_keyboard: [
							[{ text: ui.labels.list, callback_data: "action:list_channels" }],
							[{ text: ui.back, callback_data: "menu:settings" }],
						],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "cf:deploy_worker" || data === "cf:deploy_telegram" || data === "cf:deploy_bale") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id, "Deploying worker...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "deploy_worker",
						admin_chat_id: String(fromChatId),
												 platform,
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "gh:prompt_download_repo") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id);
					await editMessage(cfg, fromChatId, messageId, ui.repoDownloadPrompt, {
						inline_keyboard: [[{ text: ui.back, callback_data: "menu:github" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "gh:backup_repo") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id, "Creating encrypted backup...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "repo_backup",
						admin_chat_id: String(fromChatId),
												 platform,
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "gh:prompt_create_repo") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(cfg, cq.id);
					await editMessage(cfg, fromChatId, messageId, ui.repoCreatePrompt, {
						inline_keyboard: [[{ text: ui.back, callback_data: "menu:github" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}
		}

		const message = update.message;
		if (message && (message.text || message.caption)) {
			const chatId = message.chat.id;
			if (!isAdmin(cfg, chatId)) return new Response("OK", { status: 200 });
			const text = (message.text || message.caption || "").trim();
			const replyText = message.reply_to_message?.text || message.reply_to_message?.caption || "";

			if (text === "/start" || text === "/menu" || text === "/admin") {
				ctx.waitUntil(sendMessage(cfg, chatId, ui.mainCaption, getMainAdminKeyboard(platform)));
				return new Response("OK", { status: 200 });
			}

			if (text === "/check" || text === "/scrape") {
				ctx.waitUntil((async () => {
					const result = await dispatchGitHubWorkflow(env, "scrape.yml");
					await sendMessage(cfg, chatId, result.success ? "✅ OK" : "🔴 Error");
				})());
				return new Response("OK", { status: 200 });
			}

			const dispatchManage = async (action, inputs = {}) => {
				await dispatchGitHubWorkflow(env, "manage.yml", {
					action,
					...inputs,
					admin_chat_id: String(chatId),
											 platform,
				});
			};

			const chunkCmd = text.match(/^\/(?:set_)?chunk\s+(\S+)$/i);
			const isReplyToChunk =
			(replyText.includes("Set Chunk Size") || replyText.toLowerCase().includes("chunk") || replyText.includes("تنظیم حجم هر پارت")) &&
			/^\S+$/.test(text);
			if (chunkCmd || isReplyToChunk) {
				const size = chunkCmd ? chunkCmd[1].trim() : text;
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(size)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted value required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("set_config", { config_key: "chunk_size_mb", config_value: size });
				})());
				return new Response("OK", { status: 200 });
			}

			const storageCmd = text.match(/^\/(?:set_)?storage\s+(\S+)$/i);
			const isReplyToStorage =
			(replyText.includes("Set Storage Channel") || replyText.toLowerCase().includes("storage") || replyText.includes("تنظیم کانال ذخیره‌سازی")) &&
			isEncryptedToken(text);
			if (storageCmd || isReplyToStorage) {
				const channelId = storageCmd ? storageCmd[1].trim() : text;
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(channelId)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted value required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("set_config", { config_key: "bale_storage_channel_id", config_value: channelId });
				})());
				return new Response("OK", { status: 200 });
			}

			const newRepoCmd = text.match(/^\/(?:new_?repo|create_?repo)\s+([a-zA-Z0-9_\-\.]+)$/i);
			const isReplyToRepoCreate = replyText.includes("Create new GitHub repo") && /^[a-zA-Z0-9_\-\.]+$/.test(text);
			if (newRepoCmd || isReplyToRepoCreate) {
				const repoName = newRepoCmd ? newRepoCmd[1] : text;
				ctx.waitUntil((async () => {
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("create_repo", { new_repo_name: repoName });
				})());
				return new Response("OK", { status: 200 });
			}

			const scrapCmd = text.match(/^\/(?:scrap|scrape)\s+([^\s]+)(?:\s+(\d+))?$/i);
			if (scrapCmd) {
				const targetChan = scrapCmd[1].trim();
				const limitCount = scrapCmd[2] || "50";
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(targetChan)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted channel name required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("scrape_channel", { channel_name: targetChan, message_limit: String(limitCount) });
				})());
				return new Response("OK", { status: 200 });
			}

			if (text === "/channels" || text === "/list_channels") {
				ctx.waitUntil((async () => {
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("list_channels");
				})());
				return new Response("OK", { status: 200 });
			}

			const addChanCmd = text.match(/^\/(?:add_?channel)\s+([^\s]+)$/i) || text.match(/^\/channel\s+add\s+([^\s]+)$/i);
			if (addChanCmd) {
				const chanName = addChanCmd[1].trim();
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(chanName)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted value required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("set_config", { config_key: "add_channel", config_value: chanName });
				})());
				return new Response("OK", { status: 200 });
			}

			const delChanCmd = text.match(/^\/(?:del_?channel|remove_?channel)\s+([^\s]+)$/i) || text.match(/^\/channel\s+del\s+([^\s]+)$/i);
			if (delChanCmd) {
				const chanName = delChanCmd[1].trim();
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(chanName)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted value required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("set_config", { config_key: "remove_channel", config_value: chanName });
				})());
				return new Response("OK", { status: 200 });
			}

			const setChansCmd = text.match(/^\/set_?channels(?:\s+(.+))?$/i);
			if (setChansCmd && setChansCmd[1]) {
				const chansList = setChansCmd[1].trim();
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(chansList)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted value required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("set_config", { config_key: "set_channels", config_value: chansList });
				})());
				return new Response("OK", { status: 200 });
			}

			const telegramCmd = text.match(/^\/(?:telegram|set_telegram)(?:\s+([^\s]+))?$/i);
			if (telegramCmd) {
				const val = telegramCmd[1]?.trim();
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(val)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted value required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("set_config", { config_key: "telegram_enabled", config_value: val });
				})());
				return new Response("OK", { status: 200 });
			}

			const baleCmd = text.match(/^\/(?:bale|set_bale)(?:\s+([^\s]+))?$/i);
			if (baleCmd) {
				const val = baleCmd[1]?.trim();
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(val)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted value required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("set_config", { config_key: "bale_enabled", config_value: val });
				})());
				return new Response("OK", { status: 200 });
			}

			const wfCmd = text.match(/^\/(?:workflow|scraper|set_workflow)(?:\s+([^\s]+))?$/i);
			if (wfCmd) {
				const val = wfCmd[1]?.trim();
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(val)) { await sendMessage(cfg, chatId, "🔴 Error: Encrypted value required"); return; }
					await sendMessage(cfg, chatId, "⏳ Processing...");
					await dispatchManage("set_config", { config_key: "workflow_enabled", config_value: val });
				})());
				return new Response("OK", { status: 200 });
			}

			const repoCmd = text.match(/^\/(?:repo|clone|download|dl)\s+([^\s]+)$/i);
			const isDirectUrl = /^https?:\/\/[^\s]+$/i.test(text);
			const isEncryptedPayload = isEncryptedToken(text);
			const isReplyToRepoDownload = replyText.includes("Download GitHub repo");
			if (repoCmd || isDirectUrl || isEncryptedPayload || isReplyToRepoDownload) {
				const targetPayload = repoCmd ? repoCmd[1] : text;
				ctx.waitUntil((async () => {
					const targetIsEncrypted = isEncryptedToken(targetPayload);
					const displayInfo = targetIsEncrypted
					? "🔐 Encrypted request received..."
					: `🔗 URL: ${targetPayload.slice(0, 75)}...`;
					const sentMsg = await sendMessage(cfg, chatId, `⏳ Starting download...\n${displayInfo}`);
					const msgId = sentMsg?.result?.message_id;
					await dispatchGitHubWorkflow(env, "downloader.yml", {
						url: targetPayload,
						user_chat_id: String(chatId),
												 progress_msg_id: String(msgId || 0),
												 platform,
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ─────────────────────────────────────────────────────────
			// /git <aes:...> + فایل زیپ (کپشن)
			// ─────────────────────────────────────────────────────────
			const gitCmd = text.match(/^\/git\s+(\S+)$/i);
			if (gitCmd) {
				const gitPayload = gitCmd[1].trim();
				const doc = message.document;
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(gitPayload)) {
						await sendMessage(cfg, chatId, "🔴 Error: Encrypted git payload required.");
						return;
					}
					if (!doc || !doc.file_id) {
						await sendMessage(cfg, chatId, "🔴 Error: attach the encrypted zip file with the /git caption.");
						return;
					}
					const MAX_RAW_BYTES = 700 * 1024;
					if (typeof doc.file_size === "number" && doc.file_size > MAX_RAW_BYTES) {
						await sendMessage(cfg, chatId, `🔴 Error: zip too large (${doc.file_size} bytes). Max ~${MAX_RAW_BYTES} bytes.`);
						return;
					}
					await sendMessage(cfg, chatId, "⏳ Receiving encrypted zip and dispatching git push...");
					const fileInfo = await getFileInfo(cfg, doc.file_id);
					if (!fileInfo.ok) { await sendMessage(cfg, chatId, `🔴 Error: getFile failed (${fileInfo.error})`); return; }
					const fileBuf = await downloadFileBuffer(cfg, fileInfo.file_path);
					if (!fileBuf) { await sendMessage(cfg, chatId, "🔴 Error: failed to download zip file."); return; }
					if (fileBuf.length > MAX_RAW_BYTES) {
						await sendMessage(cfg, chatId, `🔴 Error: zip too large (${fileBuf.length} bytes). Max ~${MAX_RAW_BYTES} bytes.`);
						return;
					}
					const zipBase64 = fileBuf.toString("base64");
					const result = await dispatchGitHubWorkflow(env, "git_push.yml", {
						git_payload: gitPayload,
						zip_base64: zipBase64,
						admin_chat_id: String(chatId),
																platform,
					});
					if (!result.success) {
						await sendMessage(cfg, chatId, `🔴 Error dispatching git_push: ${result.error || "unknown"}`);
					}
				})());
				return new Response("OK", { status: 200 });
			}

			// ─────────────────────────────────────────────────────────
			// /g <aes:...> : جستجوی گوگل (dispatch به ورک‌فلو)
			// ─────────────────────────────────────────────────────────
			const gCmd = text.match(/^\/g\s+(\S+)$/i);
			if (gCmd) {
				const encQuery = gCmd[1].trim();
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(encQuery)) {
						await sendMessage(cfg, chatId, "🔴 Error: Encrypted query required.");
						return;
					}
					await sendMessage(cfg, chatId, "⏳ Searching Google...");
					const result = await dispatchGitHubWorkflow(env, "google_search.yml", {
						encrypted_query: encQuery,
						admin_chat_id: String(chatId),
																platform,
					});
					if (!result.success) {
						await sendMessage(cfg, chatId, `🔴 Error dispatching google_search: ${result.error || "unknown"}`);
					}
				})());
				return new Response("OK", { status: 200 });
			}

			// ─────────────────────────────────────────────────────────
			// /ai <aes:...> : چت با مدل آنلاین (مستقیم از ورکر)
			// ─────────────────────────────────────────────────────────
			const aiCmd = text.match(/^\/ai\s+(\S+)$/i);
			if (aiCmd) {
				const encMsg = aiCmd[1].trim();
				ctx.waitUntil((async () => {
					if (!isEncryptedToken(encMsg)) {
						await sendMessage(cfg, chatId, "🔴 Error: Encrypted message required.");
						return;
					}
					const secret = env.AES_SECRET;
					if (!secret) {
						await sendMessage(cfg, chatId, "🔴 Error: AES_SECRET not configured in worker.");
						return;
					}
					// رمزگشایی و اعتبارسنجی timestamp
					let decoded;
					try {
						const raw = encMsg.startsWith("aes:") ? encMsg.slice(4) : encMsg;
						const buf = Uint8Array.from(atob(raw.match(/.{1,2}/g).map(h => String.fromCharCode(parseInt(h, 16)))), c => c.charCodeAt(0));
						// decrypt با WebCrypto (همان الگوریتم crypto.js: AES-256-CBC + IV در ابتدا + SHA-256(secret))
						const keyRaw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
						const key = await crypto.subtle.importKey("raw", keyRaw, { name: "AES-CBC" }, false, ["decrypt"]);
						const iv = buf.slice(0, 16);
						const ciphertext = buf.slice(16);
						const plain = await crypto.subtle.decrypt({ name: "AES-CBC", iv }, key, ciphertext);
						decoded = new TextDecoder().decode(plain).trim();
					} catch (e) {
						await sendMessage(cfg, chatId, `🔴 Error: decryption failed (${e.message}).`);
						return;
					}
					const m = decoded.match(/^(\d{9,13}):([\s\S]+)$/);
					if (!m) {
						await sendMessage(cfg, chatId, "🔴 Error: message missing timestamp.");
						return;
					}
					const ts = parseInt(m[1], 10);
					const tsSec = ts > 1e11 ? Math.floor(ts / 1000) : ts;
					const drift = Math.abs(Math.floor(Date.now() / 1000) - tsSec);
					if (drift > 300) {
						await sendMessage(cfg, chatId, "🔴 Error: request timestamp expired (> 5 min).");
						return;
					}
					const userMsg = m[2].trim();

					const apiKey = env.AI_API_KEY;
					const model = env.AI_MODEL;
					if (!apiKey || !model) {
						await sendMessage(cfg, chatId, "🔴 Error: AI_API_KEY or AI_MODEL not configured in worker.");
						return;
					}

					await sendMessage(cfg, chatId, "⏳ Asking AI...");
					let answer;
					try {
						const res = await fetch("https://mstmp.ir/api/v1/chat/completions", {
							method: "POST",
							headers: {
								"Authorization": `Bearer ${apiKey}`,
								"Content-Type": "application/json",
							},
							body: JSON.stringify({
								model,
								stream: false,
								messages: [{ role: "user", content: userMsg }],
							}),
						});
						const data = await res.json();
						if (!res.ok) {
							const errText = data?.error?.message || JSON.stringify(data).slice(0, 300);
							await sendMessage(cfg, chatId, `🔴 AI API error (${res.status}): ${errText}`);
							return;
						}
						answer = data?.choices?.[0]?.message?.content || JSON.stringify(data).slice(0, 500);
					} catch (e) {
						await sendMessage(cfg, chatId, `🔴 AI request failed: ${e.message}`);
						return;
					}

					// رمزنگاری پاسخ با همان الگوریتم (AES-256-CBC، IV در ابتدا)
					let cipherHex;
					try {
						const keyRaw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
						const key = await crypto.subtle.importKey("raw", keyRaw, { name: "AES-CBC" }, false, ["encrypt"]);
						const iv = crypto.getRandomValues(new Uint8Array(16));
						const enc = await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, new TextEncoder().encode(answer));
						const combined = new Uint8Array(16 + enc.byteLength);
						combined.set(iv, 0);
						combined.set(new Uint8Array(enc), 16);
						cipherHex = Array.from(combined).map(b => b.toString(16).padStart(2, "0")).join("");
					} catch (e) {
						await sendMessage(cfg, chatId, `🔴 Error encrypting answer: ${e.message}`);
						return;
					}

					const outText = "aes:" + cipherHex;
					if (outText.length <= 3500) {
						await sendMessage(cfg, chatId, outText);
					} else {
						// پاسخ طولانی → به‌صورت سند رمزنگاری‌شده
						const raw = cipherHex;
						const bytes = new Uint8Array(raw.match(/.{1,2}/g).map(h => parseInt(h, 16)));
						await sendDocument(cfg, chatId, bytes, "ai_answer.enc", "🔒 AI answer (encrypted)");
					}
				})());
				return new Response("OK", { status: 200 });
			}
		}

		return new Response("OK", { status: 200 });
	},

	async scheduled(controller, env, ctx) {
		console.log("Cron triggered: dispatching scrape.yml...");
		ctx.waitUntil(dispatchGitHubWorkflow(env, "scrape.yml"));
	},
};

export { dispatchGitHubWorkflow, cancelGitHubWorkflow, resolvePlatformConfig, isEncryptedToken };
