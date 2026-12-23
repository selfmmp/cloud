/**
 * Cloudflare Worker برای بازوی بله (Bale Bot):
 * ۱. وب‌هوک فوق سریع با پاسخ زیر ۵۰ میلی‌ثانیه برای تمامی درخواست‌ها
 * ۲. تشخیص خودکار لینک‌های دانلود و انتقال فرآیند دانلود و استریم به GitHub Actions
 * ۳. منوی تعاملی دکمه‌های شیشه‌ای (Inline Keyboards) برای مدیریت تنظیمات، ورکرها و ریپازیتوری
 * ۴. تریگر کرون زمان‌بندی‌شده دوره‌ای (هر ۳۰ دقیقه)
 */

/**
 * ارسال درخواست به GitHub REST API جهت اجرای یک ورک‌فلو با ورودی‌های دلخواه
 */
async function dispatchGitHubWorkflow(env, workflowName, inputs = {}) {
	const owner = env.GITHUB_OWNER;
	const repo = env.GITHUB_REPO;
	const branch = env.GITHUB_BRANCH || "main";
	const token = env.GITHUB_TOKEN;

	if (!token || !owner || !repo) {
		console.error("خطا: تنظیمات گیت‌هاب (GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO) ناقص است.");
		return { success: false, error: "تنظیمات گیت‌هاب ناقص است." };
	}

	const url = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${workflowName}/dispatches`;

	try {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				"Accept": "application/vnd.github+json",
				"Authorization": `Bearer ${token}`,
				"User-Agent": "Cloudflare-Worker-Bale-Bot",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				ref: branch,
				inputs: inputs,
			}),
		});

		if (res.status === 204) {
			console.log(`گردش‌کار "${workflowName}" با موفقیت تریگر شد.`);
			return { success: true, status: 204 };
		} else {
			const errorText = await res.text();
			console.error(`خطا در فراخوانی GitHub API (${res.status}): ${errorText}`);
			return { success: false, status: res.status, error: errorText };
		}
	} catch (err) {
		console.error("خطای شبکه در ارتباط با گیت‌هاب:", err);
		return { success: false, error: err.message };
	}
}

/**
 * لغو (Cancel) یک ران در حال اجرای گیت‌هاب اکشنز با شناسه ران
 * جهت کنسل کردن دانلود جاری از طریق دکمه شیشه‌ای بله
 */
async function cancelGitHubWorkflow(env, runId) {
	const owner = env.GITHUB_OWNER;
	const repo = env.GITHUB_REPO;
	const token = env.GITHUB_TOKEN;

	if (!token || !owner || !repo) {
		console.error("خطا: تنظیمات گیت‌هاب ناقص است.");
		return { success: false, error: "تنظیمات گیت‌هاب ناقص است." };
	}
	if (!runId) {
		return { success: false, error: "شناسه ران مشخص نشده است." };
	}

	const url = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/cancel`;

	try {
		const res = await fetch(url, {
			method: "POST",
			headers: {
				"Accept": "application/vnd.github+json",
				"Authorization": `Bearer ${token}`,
				"User-Agent": "Cloudflare-Worker-Bale-Bot",
				"Content-Type": "application/json",
			},
		});

		// 202 Accepted یعنی درخواست لغو با موفقیت ثبت شد
		if (res.status === 202 || res.status === 204) {
			console.log(`درخواست لغو ران ${runId} با موفقیت ثبت شد.`);
			return { success: true, status: res.status };
		}
		const errorText = await res.text();
		console.error(`خطا در لغو ران (${res.status}): ${errorText}`);
		return { success: false, status: res.status, error: errorText };
	} catch (err) {
		console.error("خطای شبکه در ارتباط با گیت‌هاب (cancel):", err);
		return { success: false, error: err.message };
	}
}

/**
 * ارسال پیام به کاربر بله (پشتیبانی از دکمه‌های شیشه‌ای)
 */
async function sendBaleMessage(botToken, chatId, text, replyMarkup = null) {
	if (!botToken || !chatId) return null;

	const payload = {
		chat_id: chatId,
		text: text,
	};
	if (replyMarkup) {
		payload.reply_markup = replyMarkup;
	}

	try {
		const res = await fetch(`https://tapi.bale.ai/bot${botToken}/sendMessage`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		return await res.json();
	} catch (err) {
		console.error("خطا در ارسال پیام به بله:", err);
		return null;
	}
}

/**
 * ویرایش پیام در بله
 */
async function editBaleMessage(botToken, chatId, messageId, text, replyMarkup = null) {
	if (!botToken || !chatId || !messageId) return null;

	const payload = {
		chat_id: chatId,
		message_id: messageId,
		text: text,
	};
	if (replyMarkup) {
		payload.reply_markup = replyMarkup;
	}

	try {
		const res = await fetch(`https://tapi.bale.ai/bot${botToken}/editMessageText`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		return await res.json();
	} catch (err) {
		console.error("خطا در ویرایش پیام بله:", err);
		return null;
	}
}

/**
 * پاسخ به رویداد کلیک روی دکمه شیشه‌ای (answerCallbackQuery)
 */
async function answerCallbackQuery(botToken, callbackQueryId, text = "") {
	if (!botToken || !callbackQueryId) return;

	try {
		await fetch(`https://tapi.bale.ai/bot${botToken}/answerCallbackQuery`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				callback_query_id: callbackQueryId,
				text: text,
			}),
		});
	} catch (err) {
		console.error("خطا در answerCallbackQuery بله:", err);
	}
}

function isEncryptedToken(val) {
	if (!val) return false;
	const s = String(val).trim();
	return s.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(s) && s.length % 2 === 0);
}

/**
 * تولید کیبورد منوی اصلی مدیریت
 */
function getMainAdminKeyboard() {
	return {
		inline_keyboard: [
			[
				{ text: "⚙️ System Settings", callback_data: "menu:settings" },
				{ text: "☁️ Manage Workers", callback_data: "menu:workers" },
			],
			[
				{ text: "🐙 GitHub & Repo", callback_data: "menu:github" },
				{ text: "🚀 Scrape Channels Now", callback_data: "action:scrape_now" },
			],
			[
				{ text: "📥 Stream Downloader Guide", callback_data: "menu:downloader_help" },
			],
		],
	};
}

/**
 * تولید کیبورد منوی تنظیمات
 */
function getSettingsKeyboard() {
	return {
		inline_keyboard: [
			[
				{ text: "📱 Telegram", callback_data: "cfg:prompt_telegram" },
				{ text: "💬 Bale", callback_data: "cfg:prompt_bale" },
			],
			[
				{ text: "⏸️ Scraper", callback_data: "cfg:prompt_workflow" },
				{ text: "📦 Chunk Size", callback_data: "cfg:prompt_chunk_size" },
			],
			[
				{ text: "📢 Storage Channel", callback_data: "cfg:prompt_storage_channel" },
				{ text: "📡 Target Channels", callback_data: "cfg:prompt_channels" },
			],
			[
				{ text: "⬅️ Back", callback_data: "menu:main" },
			],
		],
	};
}

/**
 * تولید کیبورد مدیریت ورکرها
 */
function getWorkersKeyboard() {
	return {
		inline_keyboard: [
			[
				{ text: "🔄 Deploy Bale Worker", callback_data: "cf:deploy_bale" },
				{ text: "🔄 Deploy Telegram Worker", callback_data: "cf:deploy_telegram" },
			],
			[
				{ text: "⬅️ Back to Main Menu", callback_data: "menu:main" },
			],
		],
	};
}

/**
 * تولید کیبورد مدیریت گیت‌هاب
 */
function getGitHubKeyboard() {
	return {
		inline_keyboard: [
			[
				{ text: "🐙 Download Repo (Direct/Encrypted)", callback_data: "gh:prompt_download_repo" },
			],
			[
				{ text: "📦 Encrypted Repo Backup", callback_data: "gh:backup_repo" },
				{ text: "➕ Create New Repo", callback_data: "gh:prompt_create_repo" },
			],
			[
				{ text: "⬅️ Back to Main Menu", callback_data: "menu:main" },
			],
		],
	};
}

export default {
	async fetch(request, env, ctx) {
		const url = new URL(request.url);

		// تست دستی مرورگر
		if (url.pathname === "/trigger" || url.pathname === "/scrape") {
			const result = await dispatchGitHubWorkflow(env, "scrape.yml");
			return new Response(JSON.stringify(result, null, 2), {
				headers: { "Content-Type": "application/json; charset=utf-8" },
				status: result.success ? 200 : 500,
			});
		}

		if (request.method !== "POST") {
			return new Response("Bale Bot Worker is running.", { status: 200 });
		}

		let update;
		try {
			update = await request.json();
		} catch {
			return new Response("Bad Request", { status: 400 });
		}

		const BOT_TOKEN = env.BALE_BOT_TOKEN || env.BOT_TOKEN;
		const adminChatId = env.ADMIN_CHAT_ID;

		// --- هندل دکمه‌های شیشه‌ای (Callback Query) ---
		if (update.callback_query) {
			const cq = update.callback_query;
			const data = cq.data;
			const fromChatId = cq.message?.chat?.id;
			const messageId = cq.message?.message_id;

			// احراز هویت ادمین برای دکمه‌های مدیریتی
			if (!adminChatId || String(fromChatId) !== String(adminChatId)) {
				return new Response("OK", { status: 200 });
			}

			// هندل دکمه شیشه‌ای کنسل دانلود (dlcancel:<run_id>)
			if (data && data.startsWith("dlcancel:")) {
				const runId = data.slice("dlcancel:".length);
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id, "🚫 Cancelling download...");
					const result = await cancelGitHubWorkflow(env, runId);
					const statusText = result.success
						? "🚫 Cancel request registered. The download will stop."
						: `⚠️ Failed to cancel download: ${result.error || "unknown error"}`;
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, statusText);
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:main") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "🎛 Control Panel:", getMainAdminKeyboard());
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:settings") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "⚙️ Settings:", getSettingsKeyboard());
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:workers") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "☁️ Worker Management:", getWorkersKeyboard());
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:github") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "🐙 Repository Management:", getGitHubKeyboard());
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "menu:downloader_help") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "📥 Send direct URL to download", {
						inline_keyboard: [[{ text: "⬅️ Back", callback_data: "menu:main" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "cfg:prompt_chunk_size") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "📦 Set Chunk Size:\n`/chunk <aes:...>`", {
						inline_keyboard: [[{ text: "⬅️ Back", callback_data: "menu:settings" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "cfg:prompt_storage_channel") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "📢 Set Storage Channel:\n`/storage <aes:...>`", {
						inline_keyboard: [[{ text: "⬅️ Back", callback_data: "menu:settings" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "cfg:prompt_workflow") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "⏸️ Scraper Switch:\n`/workflow <aes:...>`", {
						inline_keyboard: [[{ text: "⬅️ Back", callback_data: "menu:settings" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "cfg:prompt_telegram") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "📱 Telegram Switch:\n`/telegram <aes:...>`", {
						inline_keyboard: [[{ text: "⬅️ Back", callback_data: "menu:settings" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "cfg:prompt_bale") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, "💬 Bale Switch:\n`/bale <aes:...>`", {
						inline_keyboard: [[{ text: "⬅️ Back", callback_data: "menu:settings" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "cfg:prompt_channels") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					await editBaleMessage(
						BOT_TOKEN,
						fromChatId,
						messageId,
						"📡 Commands:\n`/channels`\n`/add_channel <aes:...>`\n`/del_channel <aes:...>`\n`/set_channels <aes:...>`\n`/scrap <aes:...> [N]`",
						{
							inline_keyboard: [
								[{ text: "📋 List", callback_data: "action:list_channels" }],
								[{ text: "⬅️ Back", callback_data: "menu:settings" }],
							],
						}
					);
				})());
				return new Response("OK", { status: 200 });
			}

			if (data === "action:list_channels") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id, "⏳ Fetching...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "list_channels",
						admin_chat_id: String(fromChatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// Interactive message for creating new repo
			if (data === "gh:prompt_create_repo") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					const promptText =
						"➕ **Create new GitHub repo:**\n\n" +
						"Send repo name in chat.\n" +
						"Example: `my-worker-bot` or `/newrepo my-worker-bot`";
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, promptText, {
						inline_keyboard: [[{ text: "⬅️ Back", callback_data: "menu:github" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// Interactive message for downloading repo
			if (data === "gh:prompt_download_repo") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id);
					const promptText =
						"🐙 **Download GitHub repo:**\n\n" +
						"Send repo URL.\n" +
						"Also supports **encrypted (AES)**:\n\n" +
						"• Plain: `https://github.com/owner/repo`\n" +
						"• Encrypted: `aes:...` or hex\n" +
						"• Or command: `/repo https://github.com/owner/repo`\n\n" +
						"Repo will be cloned, chunked, encrypted and manifest .self sent.";
					await editBaleMessage(BOT_TOKEN, fromChatId, messageId, promptText, {
						inline_keyboard: [[{ text: "⬅️ Back", callback_data: "menu:github" }]],
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// Worker deploy action
			if (data === "cf:deploy_bale" || data === "cf:deploy_telegram") {
				const workerType = data === "cf:deploy_bale" ? "bale" : "telegram";
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id, `Deploying ${workerType} worker...`);
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "deploy_worker",
						worker_type: workerType,
						admin_chat_id: String(fromChatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// GitHub backup action
			if (data === "gh:backup_repo") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id, "Creating encrypted backup...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "repo_backup",
						admin_chat_id: String(fromChatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// Scrape now action
			if (data === "action:scrape_now") {
				ctx.waitUntil((async () => {
					await answerCallbackQuery(BOT_TOKEN, cq.id, "Channel scrape triggered...");
					await dispatchGitHubWorkflow(env, "scrape.yml");
				})());
				return new Response("OK", { status: 200 });
			}
		}

		// --- Handle text messages and incoming documents ---
		const message = update.message;
		if (message && message.text) {
			const chatId = message.chat.id;
			const text = message.text.trim();

			// Admin auth check for text commands
			if (!adminChatId || String(chatId) !== String(adminChatId)) {
				return new Response("OK", { status: 200 });
			}

			// /start or /menu or /admin command
			if (text === "/start" || text === "/menu" || text === "/admin") {
				ctx.waitUntil(
					sendBaleMessage(
						BOT_TOKEN,
						chatId,
						"🎛 Control Panel:",
						getMainAdminKeyboard()
					)
				);
				return new Response("OK", { status: 200 });
			}

			// دستور /check یا /scrape
			if (text === "/check" || text === "/scrape") {
				ctx.waitUntil((async () => {
					const res = await dispatchGitHubWorkflow(env, "scrape.yml");
					const statusText = res.success
						? "✅ OK"
						: "🔴 Error";
					await sendBaleMessage(BOT_TOKEN, chatId, statusText);
				})());
				return new Response("OK", { status: 200 });
			}

			// بررسی ریپلای کاربر به پیام‌های بازو
			const replyText = message.reply_to_message?.text || "";

			// 1. Chunk Size setting
			const chunkCmd = text.match(/^\/(?:set_)?chunk\s+(\S+)$/i);
			const isReplyToChunk = (replyText.includes("Set Chunk Size") || replyText.includes("chunk") || replyText.includes("تنظیم حجم هر پارت")) && /^\S+$/.test(text);
			if (chunkCmd || isReplyToChunk) {
				const size = chunkCmd ? chunkCmd[1] : text;
				const isEncrypted = size.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(size) && size.length % 2 === 0);
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted value required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "set_config",
						config_key: "chunk_size_mb",
						config_value: size,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// 2. Storage Channel setting (encrypted timestamped value required)
			const storageCmd = text.match(/^\/(?:set_)?storage\s+(\S+)$/i);
			const isReplyToStorage =
				(replyText.includes("Set Storage Channel") ||
					replyText.includes("storage") ||
					replyText.includes("تنظیم کانال ذخیره‌سازی")) &&
				(text.startsWith("aes:") || /^[0-9a-fA-F]{32,}$/.test(text));
			if (storageCmd || isReplyToStorage) {
				const channelId = storageCmd ? storageCmd[1] : text;
				const isEncrypted = channelId.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(channelId) && channelId.length % 2 === 0);
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted value required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "set_config",
						config_key: "bale_storage_channel_id",
						config_value: channelId,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۳. ساخت ریپازیتوری جدید در گیت‌هاب
			const newRepoCmd = text.match(/^\/(?:new_?repo|create_?repo)\s+([a-zA-Z0-9_\-\.]+)$/i);
			const isReplyToRepoCreate = replyText.includes("Create new GitHub repo") && /^[a-zA-Z0-9_\-\.]+$/.test(text);
			if (newRepoCmd || isReplyToRepoCreate) {
				const repoName = newRepoCmd ? newRepoCmd[1] : text;
				ctx.waitUntil((async () => {
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "create_repo",
						new_repo_name: repoName,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۴. اسکرپ دستی N پیام آخر یک کانال مشخص (/scrap <channel_or_aes> [limit])
			const scrapCmd = text.match(/^\/(?:scrap|scrape)\s+([^\s]+)(?:\s+(\d+))?$/i);
			if (scrapCmd) {
				const targetChan = scrapCmd[1].trim();
				const limitCount = scrapCmd[2] || "50";
				const isEncrypted = targetChan.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(targetChan) && targetChan.length % 2 === 0);
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted channel name required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "scrape_channel",
						channel_name: targetChan,
						message_limit: String(limitCount),
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۵. مشاهده لیست کانال‌های هدف (/channels یا /list_channels)
			if (text === "/channels" || text === "/list_channels") {
				ctx.waitUntil((async () => {
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "list_channels",
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۶. افزودن کانال به لیست کانال‌های هدف (/add_channel <name_or_aes>)
			const addChanCmd = text.match(/^\/(?:add_?channel)\s+([^\s]+)$/i) || text.match(/^\/channel\s+add\s+([^\s]+)$/i);
			if (addChanCmd) {
				const chanName = addChanCmd[1].trim();
				const isEncrypted = chanName.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(chanName) && chanName.length % 2 === 0);
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted value required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "set_config",
						config_key: "add_channel",
						config_value: chanName,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۷. حذف کانال از لیست کانال‌های هدف (/del_channel <name_or_aes>)
			const delChanCmd = text.match(/^\/(?:del_?channel|remove_?channel)\s+([^\s]+)$/i) || text.match(/^\/channel\s+del\s+([^\s]+)$/i);
			if (delChanCmd) {
				const chanName = delChanCmd[1].trim();
				const isEncrypted = chanName.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(chanName) && chanName.length % 2 === 0);
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted value required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "set_config",
						config_key: "remove_channel",
						config_value: chanName,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۸. تنظیم همزمان چند کانال (/set_channels <list_or_aes>)
			const setChansCmd = text.match(/^\/set_?channels(?:\s+(.+))?$/i);
			if (setChansCmd && setChansCmd[1]) {
				const chansList = setChansCmd[1].trim();
				const isEncrypted = chansList.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(chansList) && chansList.length % 2 === 0);
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted value required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "set_config",
						config_key: "set_channels",
						config_value: chansList,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۹. سوییچ محافظت‌شده تلگرام (/telegram <aes:...>)
			const telegramCmd = text.match(/^\/(?:telegram|set_telegram)(?:\s+([^\s]+))?$/i);
			if (telegramCmd) {
				const val = telegramCmd[1]?.trim();
				const isEncrypted = val && (val.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(val) && val.length % 2 === 0));
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted value required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "set_config",
						config_key: "telegram_enabled",
						config_value: val,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۱۰. سوییچ محافظت‌شده بله (/bale <aes:...>)
			const baleCmd = text.match(/^\/(?:bale|set_bale)(?:\s+([^\s]+))?$/i);
			if (baleCmd) {
				const val = baleCmd[1]?.trim();
				const isEncrypted = val && (val.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(val) && val.length % 2 === 0));
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted value required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "set_config",
						config_key: "bale_enabled",
						config_value: val,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۱۰. سوییچ محافظت‌شده اسکرپر (/workflow <aes:...> یا /scraper <aes:...>)
			const wfCmd = text.match(/^\/(?:workflow|scraper|set_workflow)(?:\s+([^\s]+))?$/i);
			if (wfCmd) {
				const val = wfCmd[1]?.trim();
				const isEncrypted = val && (val.startsWith("aes:") || (/^[0-9a-fA-F]{32,}$/.test(val) && val.length % 2 === 0));
				ctx.waitUntil((async () => {
					if (!isEncrypted) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Encrypted value required");
						return;
					}
					await sendBaleMessage(BOT_TOKEN, chatId, "⏳ Processing...");
					await dispatchGitHubWorkflow(env, "manage.yml", {
						action: "set_config",
						config_key: "workflow_enabled",
						config_value: val,
						admin_chat_id: String(chatId),
						platform: "bale",
					});
				})());
				return new Response("OK", { status: 200 });
			}

			// ۴. تشخیص درخواست دانلود (لینک عادی، لینک رمزشده یا ریپازیتوری)
			const repoCmd = text.match(/^\/(?:repo|clone|download|dl)\s+([^\s]+)$/i);
			const isDirectUrl = /^https?:\/\/[^\s]+$/i.test(text);
			const isEncryptedPayload = /^aes:[0-9a-fA-F]+$/i.test(text) || (/^[0-9a-fA-F]{32,}$/i.test(text) && text.length % 2 === 0);
			const isReplyToRepoDownload = replyText.includes("Download GitHub repo");

			if (repoCmd || isDirectUrl || isEncryptedPayload || isReplyToRepoDownload) {
				const targetPayload = repoCmd ? repoCmd[1] : text;

				ctx.waitUntil((async () => {
					// احراز هویت ادمین
					if (adminChatId && String(chatId) !== String(adminChatId)) {
						await sendBaleMessage(BOT_TOKEN, chatId, "🔴 Error: Unauthorized");
						return;
					}

					const displayInfo = isEncryptedPayload
						? "🔐 Processing..."
						: `🔗 CMD: ${targetPayload.slice(0, 75)}...`;

					// ارسال پیام اولیه وضعیت به کاربر
					const sentMsg = await sendBaleMessage(
						BOT_TOKEN,
						chatId,
						`⏳ Starting download...\n${displayInfo}`
					);

					const msgId = sentMsg?.result?.message_id;

					// تریگر کردن ورک‌فلو دانلودر در گیت‌هاب اکشنز در چند میلی‌ثانیه
					await dispatchGitHubWorkflow(env, "downloader.yml", {
						url: targetPayload,
						user_chat_id: String(chatId),
						progress_msg_id: String(msgId || 0),
						platform: "bale",
					});
				})());

				// پاسخ فوری به سرور بله در کمتر از ۵۰ میلی‌ثانیه
				return new Response("OK", { status: 200 });
			}
		}

		return new Response("OK", { status: 200 });
	},

	// زمان‌بندی تریگر کرون کلادفلیر (هر ۳۰ دقیقه)
	async scheduled(controller, env, ctx) {
		console.log("Cron triggered (Bale Worker): Calling GitHub Actions...");
ctx.waitUntil(dispatchGitHubWorkflow(env, "scrape.yml"));
  },
};

export { dispatchGitHubWorkflow, cancelGitHubWorkflow };
