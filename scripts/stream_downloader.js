import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	encryptAes,
	decryptAes,
	createStreamCipher,
	encryptFilename,
} from "./crypto.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_FILE = path.join(__dirname, "..", "data", "data.json");
const EXAMPLE_DATA_FILE = path.join(__dirname, "..", "data", "data.json.example");

/**
 * خواندن تنظیمات برنامه
 */
function loadConfig(secret) {
	let rawBuffer = null;
	if (fs.existsSync(DATA_FILE)) {
		rawBuffer = fs.readFileSync(DATA_FILE);
	} else if (fs.existsSync(EXAMPLE_DATA_FILE)) {
		rawBuffer = fs.readFileSync(EXAMPLE_DATA_FILE);
	}

	const defaultConfig = {
		workflow_enabled: true,
		telegram_enabled: true,
		bale_enabled: true,
		encryption_enabled: true,
		chunk_size_mb: 20,
		bale_storage_channel_id: "",
		telegram_storage_channel_id: "",
		target_channels: [],
	};

	if (!rawBuffer || rawBuffer.length === 0) return defaultConfig;

	try {
		return { ...defaultConfig, ...JSON.parse(rawBuffer.toString("utf-8")) };
	} catch {
		if (secret) {
			try {
				const decrypted = decryptAes(rawBuffer, secret);
				return { ...defaultConfig, ...JSON.parse(decrypted.toString("utf-8")) };
			} catch (err) {
				console.error("خطا در رمزگشایی data.json:", err.message);
			}
		}
	}
	return defaultConfig;
}

/**
 * ساخت دکمه شیشه‌ای (Inline Keyboard) برای کنسل کردن دانلود جاری
 * شناسه ران گیت‌هاب اکشن از متغیر محیطی GITHUB_RUN_ID خوانده می‌شود
 */
function buildCancelKeyboard() {
	const runId = process.env.GITHUB_RUN_ID;
	if (!runId) return null;
	return {
		inline_keyboard: [
			[{ text: "🚫 Cancel Download", callback_data: `dlcancel:${runId}` }],
		],
	};
}

/**
 * ساخت آدرس Bot API برای پلتفرم انتخاب‌شده (bale | telegram)
 */
function getBotApiUrl(apiBase, botToken, method) {
	return `${apiBase}/bot${botToken}/${method}`;
}

/**
 * ویرایش یک پیام در بله یا تلگرام
 */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function editPlatformMessage(
	apiBase,
	botToken,
	chatId,
	messageId,
	text,
	replyMarkup = null,
	options = {}
) {
	if (!apiBase || !botToken || !chatId || !messageId) return;
	const retries = options.retries ?? 2;
	const timeoutMs = options.timeoutMs ?? 15000;
	const payload = {
		chat_id: chatId,
		message_id: messageId,
		text: text,
	};
	if (replyMarkup) payload.reply_markup = replyMarkup;

	let lastError = null;
	for (let attempt = 1; attempt <= retries; attempt++) {
		try {
			const res = await fetch(getBotApiUrl(apiBase, botToken, "editMessageText"), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (res.ok === false) {
				const errText = typeof res.text === "function" ? await res.text().catch(() => "") : "";
				throw new Error(`[${res.status}] ${errText || res.statusText || "HTTP error"}`);
			}
			const data = typeof res.json === "function" ? await res.json().catch(() => null) : null;
			if (data && data.ok === false) {
				if (/message is not modified/i.test(String(data.description || ""))) return;
				throw new Error(data.description || "Bot API rejected message edit");
			}
			return;
		} catch (err) {
			lastError = err;
			if (attempt < retries) await sleep(Math.min(1000 * attempt, 3000));
		}
	}
	console.warn("عدم امکان ویرایش پیام:", lastError?.message || "unknown error");
}

/**
 * Resolve the Bale storage destination independently from the platform
 * receiving progress updates and the final manifest. The platform argument
 * is kept explicit to make the cross-platform routing contract testable.
 */
function resolveStorageConfig(platform, env, config) {
	void platform;
	const storagePlatform = "bale";
	const botToken = env.BALE_BOT_TOKEN;
	const channelId = env.BALE_STORAGE_CHANNEL_ID || config.bale_storage_channel_id;

	return {
		platform: storagePlatform,
		apiBase: "https://tapi.bale.ai",
		botToken,
		channelId,
	};
}

/**
 * آپلود یک پارت به کانال با مکانیزم ۳ بار تلاش مجدد (Retry)
 * platform به صورت پیش‌فرض bale است تا سازگاری API قبلی حفظ شود.
 */
async function uploadPartWithRetry(
	botToken,
	channelId,
	partBuffer,
	partFilename,
	retries = 3,
	platform = "bale"
) {
	const apiBase = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
	let attempt = 0;
	let lastError = "خطای نامشخص";
	while (attempt < retries) {
		attempt++;
		try {
			const formData = new FormData();
			formData.append("chat_id", channelId);
			formData.append(
				"document",
				new Blob([partBuffer], { type: "application/octet-stream" }),
				partFilename
			);

			const res = await fetch(getBotApiUrl(apiBase, botToken, "sendDocument"), {
				method: "POST",
				body: formData,
			});

			if (res.ok) {
				const data = await res.json();
				if (data.ok && data.result) {
					const doc = data.result.document || {};
					const fileId = doc.file_id || String(data.result.message_id);
					const filePath =
						platform === "telegram" && doc.file_id
							? await getTelegramFilePath(botToken, doc.file_id)
							: null;
					return {
						success: true,
						file_id: fileId,
						file_path: filePath || undefined,
						message_id: data.result.message_id,
					};
				}
				lastError = JSON.stringify(data);
			} else {
				const errText = await res.text();
				lastError = `[${res.status}] ${errText}`;
				console.warn(`تلاش ${attempt} ناموفق در آپلود ${partFilename}: ${lastError}`);
			}
		} catch (err) {
			lastError = `خطای شبکه: ${err.message}`;
			console.warn(`خطای شبکه در تلاش ${attempt} برای ${partFilename}: ${err.message}`);
		}

		if (attempt < retries) {
			await new Promise((resolve) => setTimeout(resolve, 3000));
		}
	}
	return { success: false, error: lastError };
}

/**
 * فرمت‌بندی سایز به MB یا GB
 */
function formatBytes(bytes) {
	if (bytes === 0) return "0 B";
	const k = 1024;
	const sizes = ["B", "KB", "MB", "GB", "TB"];
	const i = Math.floor(Math.log(bytes) / Math.log(k));
	return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + " " + sizes[i];
}

/**
 * فرمت‌بندی ثانیه به زمان mm:ss
 */
function formatSeconds(secs) {
	if (secs === null || secs === undefined || isNaN(secs) || secs < 0 || !isFinite(secs)) return "--:--";
	const m = Math.floor(secs / 60);
	const s = Math.floor(secs % 60);
	return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
}

/**
 * تجزیه هدر Content-Range برای ادامه‌ی دانلود از نقطه‌ی قطع‌شده
 */
function parseContentRange(value) {
	if (!value) return null;
	const match = String(value).match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
	if (!match) return null;
	return {
		start: Number(match[1]),
		end: Number(match[2]),
		total: match[3] === "*" ? 0 : Number(match[3]),
	};
}

/**
 * دانلود مستقیم یک فایل به فایل موقت با تلاش مجدد و ادامه از نقطه‌ی قطع (HTTP Range)
 */
async function downloadFileToPath(url, destinationPath, options = {}) {
	const retries = options.retries ?? 5;
	const retryDelayMs = options.retryDelayMs ?? 1500;
	const idleTimeoutMs = options.idleTimeoutMs ?? 60000;
	const onProgress = options.onProgress || (() => {});
	let received = 0;
	let totalSize = 0;
	let filename = extractFilename(url, null);
	let lastError = null;

	for (let attempt = 1; attempt <= retries; attempt++) {
		let handle = null;
		let controller = null;
		let idleTimer = null;
		const resetIdleTimer = () => {
			if (idleTimer) clearTimeout(idleTimer);
			idleTimer = setTimeout(() => controller?.abort(new Error("Download stalled")), idleTimeoutMs);
		};

		try {
			const headers = { "Accept-Encoding": "identity" };
			if (received > 0) headers.Range = `bytes=${received}-`;

			controller = new AbortController();
			resetIdleTimer();
			const res = await fetch(url, { headers, signal: controller.signal });

			if (res.status === 416 && received > 0) {
				if (totalSize > 0 && received >= totalSize) {
					clearTimeout(idleTimer);
					return { filename, totalSize, receivedBytes: received, attempts: attempt };
				}
				received = 0;
				throw new Error("Server rejected resume range; restarting download");
			}

			if (!res.ok) {
				const err = new Error(`Download server error: ${res.status} ${res.statusText || ""}`.trim());
				err.status = res.status;
				err.retryable = res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500;
				throw err;
			}

			const contentDisposition = res.headers?.get?.("content-disposition");
			if (contentDisposition) filename = extractFilename(url, contentDisposition);

			const contentLength = Number(res.headers?.get?.("content-length") || 0);
			const contentEncoding = (res.headers?.get?.("content-encoding") || "").toLowerCase();
			const contentRange = parseContentRange(res.headers?.get?.("content-range"));
			let append = false;

			if (received > 0 && res.status === 206) {
				if (!contentRange || contentRange.start !== received) {
					received = 0;
					throw new Error("Server returned an unexpected Content-Range; restarting download");
				}
				append = true;
				if (contentRange.total > 0) totalSize = contentRange.total;
			} else if (res.status === 200) {
				if (received > 0) {
					console.warn(`Server ignored resume range at ${received} bytes; restarting from zero.`);
					received = 0;
				}
				totalSize = contentEncoding && contentEncoding !== "identity" ? 0 : contentLength > 0 ? contentLength : 0;
			} else if (res.status === 206) {
				if (!contentRange || contentRange.start !== 0) {
					throw new Error("Server returned an unexpected Content-Range");
				}
				totalSize =
					contentRange.total > 0
						? contentRange.total
						: contentEncoding && contentEncoding !== "identity"
							? 0
							: contentLength;
			} else {
				throw new Error(`Unexpected download response status: ${res.status}`);
			}

			if (!res.body) throw new Error("Download response has no body");

			resetIdleTimer();
			handle = await fs.promises.open(destinationPath, append ? "a" : "w");
			const reader = res.body.getReader();
			while (true) {
				resetIdleTimer();
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || value.length === 0) continue;
				const buf = Buffer.from(value);
				await handle.write(buf);
				received += buf.length;
				onProgress(received, totalSize);
			}
			await handle.close();
			handle = null;
			clearTimeout(idleTimer);

			if (totalSize > 0 && received < totalSize) {
				throw new Error(`Incomplete download (${received}/${totalSize} bytes)`);
			}
			return { filename, totalSize: totalSize > 0 ? totalSize : received, receivedBytes: received, attempts: attempt };
		} catch (err) {
			clearTimeout(idleTimer);
			if (handle) {
				try {
					await handle.close();
				} catch {}
			}
			lastError = err;
			if (err.status && err.retryable === false) throw err;
			if (attempt >= retries) break;
			console.warn(`Download attempt ${attempt}/${retries} failed at ${received} bytes: ${err.message}. Retrying...`);
			if (retryDelayMs > 0) await sleep(Math.min(retryDelayMs * attempt, 10000));
		}
	}

	const error = new Error(`Download failed after ${retries} attempts: ${lastError?.message || lastError}`);
	error.cause = lastError;
	throw error;
}

/**
 * استخراج نام فایل از هدر یا آدرس اینترنتی
 */
function extractFilename(url, contentDisposition) {
	if (contentDisposition) {
		const match = contentDisposition.match(/filename\*?=['"]?(?:UTF-\d['"]*)?([^;\r\n"']*)['"]?/i);
		if (match && match[1]) {
			return decodeURIComponent(match[1]);
		}
	}
	try {
		const parsed = new URL(url);
		const base = path.basename(parsed.pathname);
		if (base && base.length > 1) return decodeURIComponent(base);
	} catch {}
	return `download_${Date.now()}`;
}

/**
 * بررسی و رمزگشایی آدرس ورودی در صورت رمزشده بودن
 */
function resolveDownloadUrl(rawInput, secret) {
	if (!rawInput) return "";
	let trimmed = rawInput.trim();
	if (/^https?:\/\//i.test(trimmed)) {
		return trimmed;
	}

	let cleanCipher = trimmed.startsWith("aes:") ? trimmed.slice(4).trim() : trimmed;
	let buf = null;
	if (/^[0-9a-fA-F]+$/.test(cleanCipher) && cleanCipher.length % 2 === 0) {
		buf = Buffer.from(cleanCipher, "hex");
	} else {
		try {
			buf = Buffer.from(cleanCipher, "base64");
		} catch {}
	}

	if (buf && secret) {
		try {
			const decrypted = decryptAes(buf, secret);
			let decStr = decrypted.toString("utf-8").trim();
			// پشتیبانی از فرمت زمان‌دار Anti-Replay: <unix_timestamp>:<url>
			const timestamped = decStr.match(/^\d{9,13}:([\s\S]+)$/);
			if (timestamped) {
				decStr = timestamped[1].trim();
			}
			if (/^https?:\/\//i.test(decStr)) {
				return decStr;
			}
		} catch (err) {
			console.error("خطا در رمزگشایی آدرس ورودی:", err.message);
		}
	}
	return trimmed;
}

/**
 * بررسی اینکه آیا آدرس یک مخزن گیت یا گیت‌هاب است
 */
function isGitRepoUrl(url) {
	if (!url) return false;

	// رد کردن لینک‌های دانلود (releases/archive/raw و ...)
	if (/\/(releases|archive|raw|blob|download)\//i.test(url)) return false;

	// مخازن شناخته‌شده (GitHub / GitLab / Bitbucket) یا هر آدرس با پسوند .git
	return (
		/^https?:\/\/(www\.)?(github\.com|gitlab\.com|bitbucket\.org)\/[^\/\s]+\/[^\/\s]+?(\.git)?\/?$/i.test(url) ||
		/^https?:\/\/[^\/\s]+\/[^\/\s]+\/[^\/\s]+\.git\/?$/i.test(url)
	);
}

/**
 * ژنراتور یکپارچه استریم برای خواندن داده‌ها از شبکه یا فایل محلی
 */
async function* createDataStream(fetchResponse, localFilePath) {
	if (localFilePath) {
		const stream = fs.createReadStream(localFilePath, { highWaterMark: 64 * 1024 });
		for await (const chunk of stream) {
			yield chunk;
		}
	} else if (fetchResponse && fetchResponse.body) {
		const reader = fetchResponse.body.getReader();
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			yield Buffer.from(value);
		}
	}
}

/**
 * اجرای اصلی دانلودر استریم
 */
async function runDownloader() {
	const rawUrl = process.env.DOWNLOAD_URL || process.argv[2];
	const userChatId = process.env.USER_CHAT_ID || process.argv[3];
	const progressMsgId = process.env.PROGRESS_MSG_ID || process.argv[4];
	const secret = process.env.AES_SECRET;
	const platform = String(process.env.PLATFORM || "bale").toLowerCase() === "telegram" ? "telegram" : "bale";
	const apiBase = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
	const botToken = platform === "telegram" ? process.env.BOT_TOKEN : process.env.BALE_BOT_TOKEN;

	if (!rawUrl || !userChatId) {
		console.error("خطا: آدرس دانلود (DOWNLOAD_URL) یا شناسه کاربر (USER_CHAT_ID) مشخص نشده است.");
		process.exit(1);
	}
	if (!botToken) {
		console.error(`خطا: توکن ربات برای پلتفرم ${platform} تنظیم نشده است.`);
		process.exit(1);
	}

	const downloadUrl = resolveDownloadUrl(rawUrl, secret);
	const config = loadConfig(secret);
	const storageConfig = resolveStorageConfig(platform, process.env, config);
	const storageChannelId = storageConfig.channelId;
	const rawChunkMb = Number(process.env.CHUNK_SIZE_MB || config.chunk_size_mb || 20);
	// سرور بله سقف آپلود ۵۰ مگابایت دارد، به دلیل هدرها و multipart، سقف ایمن ۴۰ مگابایت است
	let chunkSizeMb = rawChunkMb;
	if (chunkSizeMb > 40) {
		console.warn(`توجه: حجم پارت ${rawChunkMb}MB بیش از سقف ۵۰ مگابایتی بله است (خطای 413). حجم به ۴۰ مگابایت تنظیم گردید.`);
		chunkSizeMb = 40;
	}
	const maxChunkSizeBytes = chunkSizeMb * 1024 * 1024;
	const isEncryptionEnabled = config.encryption_enabled !== false && Boolean(secret);

	if (!storageChannelId) {
		const msg = "❌ Error: Bale storage channel ID (BALE_STORAGE_CHANNEL_ID / bale_storage_channel_id) is not specified.";
		console.error(msg);
		await editPlatformMessage(apiBase, botToken, userChatId, progressMsgId, msg);
		process.exit(1);
	}
	if (!storageConfig.botToken) {
		const msg = "❌ Error: BALE_BOT_TOKEN is required to upload download chunks to Bale storage.";
		console.error(msg);
		await editPlatformMessage(apiBase, botToken, userChatId, progressMsgId, msg);
		process.exit(1);
	}

	console.log(`Starting processing and download: ${downloadUrl}`);
	console.log(
		`Platform: ${platform} | Storage: Bale | Target channel: ${storageChannelId} | Chunk size: ${chunkSizeMb}MB | Encryption: ${isEncryptionEnabled}`
	);

	await editPlatformMessage(
		apiBase,
		botToken,
		userChatId,
		progressMsgId,
		"⏳ Checking and starting download process...",
		buildCancelKeyboard()
	);

	let filename = `download_${Date.now()}`;
	let totalSize = 0;
	let tempRepoDir = null;
	let tempZipPath = null;
	let tempDownloadPath = null;

	// مدیریت کنسل شدن دانلود (سیگنال‌های ارسالی از گیت‌هاب اکشنز هنگام cancel)
	let cancelled = false;
	const cleanupTempFiles = () => {
		try {
			if (tempRepoDir && fs.existsSync(tempRepoDir)) fs.rmSync(tempRepoDir, { recursive: true, force: true });
			if (tempZipPath && fs.existsSync(tempZipPath)) fs.unlinkSync(tempZipPath);
			if (tempDownloadPath && fs.existsSync(tempDownloadPath)) fs.unlinkSync(tempDownloadPath);
		} catch {}
	};
	const handleCancelSignal = async (signal) => {
		if (cancelled) return;
		cancelled = true;
		console.warn(`سیگنال ${signal} دریافت شد؛ دانلود کنسل می‌شود.`);
		cleanupTempFiles();
		await editPlatformMessage(
			apiBase,
			botToken,
			userChatId,
			progressMsgId,
			"🚫 Download cancelled by user. The process has been stopped."
		);
		process.exit(130);
	};
	process.on("SIGTERM", () => handleCancelSignal("SIGTERM"));
	process.on("SIGINT", () => handleCancelSignal("SIGINT"));

	const isGit = isGitRepoUrl(downloadUrl);

	if (isGit) {
		// Git repository mode (Cloning & Packaging)
		let repoName = "repository";
		const repoMatch = downloadUrl.match(/github\.com\/[^\/]+\/([^\/\.\s]+)/i) || downloadUrl.match(/\/([^\/\.\s]+)(?:\.git)?$/i);
		if (repoMatch && repoMatch[1]) {
			repoName = repoMatch[1];
		}
		filename = `${repoName}.zip`;

		await editPlatformMessage(
			apiBase,
			botToken,
			userChatId,
			progressMsgId,
			`🐙 Repository detected: ${repoName}\nCloning and archiving repository source on server...`,
			buildCancelKeyboard()
		);

		const tmpBase = os.tmpdir();
		tempRepoDir = path.join(tmpBase, `repo_${Date.now()}`);
		tempZipPath = path.join(tmpBase, `${repoName}_${Date.now()}.zip`);

		let cloneUrl = downloadUrl;
		const ghToken = process.env.GITHUB_TOKEN;
		if (ghToken && downloadUrl.includes("github.com") && !downloadUrl.includes("@")) {
			cloneUrl = downloadUrl.replace("https://github.com", `https://x-access-token:${ghToken}@github.com`);
		}

		try {
			console.log(`Cloning repo: git clone --depth 1 "${downloadUrl}"...`);
			execSync(`git clone --depth 1 "${cloneUrl}" "${tempRepoDir}"`, { stdio: "pipe" });
			execSync(`cd "${tempRepoDir}" && zip -r -q "${tempZipPath}" . -x ".git/*"`, { stdio: "pipe" });
			totalSize = fs.statSync(tempZipPath).size;
			console.log(`Repository archived successfully: ${filename} (${formatBytes(totalSize)})`);
		} catch (cloneErr) {
			const errMsg = `❌ Error cloning and archiving repository:\n${cloneErr.message}`;
			console.error(errMsg);
			await editPlatformMessage(apiBase, botToken, userChatId, progressMsgId, errMsg);
			if (tempRepoDir && fs.existsSync(tempRepoDir)) fs.rmSync(tempRepoDir, { recursive: true, force: true });
			if (tempZipPath && fs.existsSync(tempZipPath)) fs.unlinkSync(tempZipPath);
			process.exit(1);
		}
	} else {
		// Direct web download mode: download to a temp file with retry/resume so
		// an upstream connection drop does not lose already-downloaded bytes.
		tempDownloadPath = path.join(os.tmpdir(), `download_${Date.now()}_${process.pid}`);

		const downloadStartedAt = Date.now();
		let lastDownloadProgressEdit = 0;
		let activeProgressEdit = null;

		const scheduleDownloadProgress = (downloadedBytes, downloadTotalBytes) => {
			const now = Date.now();
			if (now - lastDownloadProgressEdit < 2500 || activeProgressEdit) return;
			lastDownloadProgressEdit = now;
			const elapsedSec = Math.max(0.001, (now - downloadStartedAt) / 1000);
			const speedBps = downloadedBytes / elapsedSec;
			const etaSec =
				downloadTotalBytes > 0 && speedBps > 0
					? Math.max(0, downloadTotalBytes - downloadedBytes) / speedBps
					: 0;
			const pct = downloadTotalBytes > 0 ? Math.min(100, (downloadedBytes / downloadTotalBytes) * 100) : 0;
			const filled = downloadTotalBytes > 0 ? Math.round(pct / 10) : 3;
			const gauge = "▰".repeat(filled) + "▱".repeat(10 - filled);
			const text =
				`📥 Downloading...\n\n` +
				`${gauge} ${downloadTotalBytes > 0 ? `${pct.toFixed(1)}%` : "Processing"}\n` +
				`📊 Size: ${formatBytes(downloadedBytes)} / ${downloadTotalBytes > 0 ? formatBytes(downloadTotalBytes) : "Unknown"}\n` +
				`🚀 Speed: ${formatBytes(speedBps)}/s\n` +
				`⏱ Time: ${formatSeconds(elapsedSec)} | Remaining: ${formatSeconds(etaSec)}`;
			const promise = editPlatformMessage(
				apiBase,
				botToken,
				userChatId,
				progressMsgId,
				text,
				buildCancelKeyboard(),
				{ retries: 1, timeoutMs: 10000 }
			).finally(() => {
				if (activeProgressEdit === promise) activeProgressEdit = null;
			});
			activeProgressEdit = promise;
		};

		const flushProgressEdit = async () => {
			if (activeProgressEdit) {
				await activeProgressEdit;
				activeProgressEdit = null;
			}
		};

		try {
			console.log(`Downloading direct URL: ${downloadUrl}`);
			const downloaded = await downloadFileToPath(downloadUrl, tempDownloadPath, {
				retries: 5,
				onProgress: scheduleDownloadProgress,
			});
			filename = downloaded.filename;
			totalSize = downloaded.receivedBytes;
			console.log(
				`Direct download complete: ${filename} (${formatBytes(totalSize)}), attempts: ${downloaded.attempts}`
			);
			await flushProgressEdit();
			await editPlatformMessage(
				apiBase,
				botToken,
				userChatId,
				progressMsgId,
				`📥 Download complete: ${filename}\n💾 Size: ${formatBytes(totalSize)}\n⏳ Processing and uploading chunks...`,
				buildCancelKeyboard()
			);
		} catch (err) {
			await flushProgressEdit();
			const msg = `❌ Error downloading file:\n${err.message}`;
			console.error(msg);
			await editPlatformMessage(apiBase, botToken, userChatId, progressMsgId, msg);
			cleanupTempFiles();
			process.exit(1);
		}
	}

	// آماده‌سازی سایفر استریم پیوسته در صورت فعال بودن رمزنگاری
	let streamCipher = null;
	let streamIv = null;
	if (isEncryptionEnabled) {
		const cipherInfo = createStreamCipher(secret);
		streamCipher = cipherInfo.cipher;
		streamIv = cipherInfo.iv;
	}

	const parts = [];
	let currentChunkBuffers = [];
	let currentChunkBytes = 0;
	let partNumber = 1;
	let totalDownloadedBytes = 0;
	const startTime = Date.now();
	let lastProgressUpdateTime = 0;

	// اگر رمزنگاری فعال باشد، پارت اول با ۱۶ بایت IV آغاز می‌شود
	if (isEncryptionEnabled && streamIv) {
		currentChunkBuffers.push(streamIv);
		currentChunkBytes += streamIv.length;
	}

	const dataStream = createDataStream(null, tempDownloadPath || tempZipPath);

	for await (const chunk of dataStream) {
		if (cancelled) break;
		totalDownloadedBytes += chunk.length;

		// رمزنگاری پیوسته دیتا به صورت استریم
		let processedChunk;
		if (isEncryptionEnabled && streamCipher) {
			processedChunk = streamCipher.update(chunk);
		} else {
			processedChunk = chunk;
		}

		currentChunkBuffers.push(processedChunk);
		currentChunkBytes += processedChunk.length;

		// نمایش پیشرفت زنده در بله (حداکثر هر ۲.۵ ثانیه یک‌بار)
		const now = Date.now();
		if (now - lastProgressUpdateTime > 2500) {
			lastProgressUpdateTime = now;
			const elapsedSec = (now - startTime) / 1000;
			const speedBps = elapsedSec > 0 ? totalDownloadedBytes / elapsedSec : 0;
			let etaSec = 0;
			let percentStr = "";
			let progressGauge = "";

			if (totalSize > 0) {
				const pct = Math.min(100, (totalDownloadedBytes / totalSize) * 100);
				percentStr = `${pct.toFixed(1)}%`;
				const gaugeFilled = Math.round(pct / 10);
				progressGauge = "▰".repeat(gaugeFilled) + "▱".repeat(10 - gaugeFilled);
				const remainingBytes = Math.max(0, totalSize - totalDownloadedBytes);
				etaSec = speedBps > 0 ? remainingBytes / speedBps : 0;
			} else {
				percentStr = "Processing";
				progressGauge = "▰▰▰▰▱▱▱▱▱▱";
			}

			const progressText =
				`📥 Streaming...\n\n` +
				`${progressGauge} ${percentStr}\n` +
				`📊 Size: ${formatBytes(totalDownloadedBytes)} / ${totalSize > 0 ? formatBytes(totalSize) : "Unknown"}\n` +
				`🚀 Speed: ${formatBytes(speedBps)}/s\n` +
				`⏱ Time: ${formatSeconds(elapsedSec)} | Remaining: ${formatSeconds(etaSec)}\n` +
				`📦 Chunk: #${partNumber}`;

			await editPlatformMessage(
				apiBase,
				botToken,
				userChatId,
				progressMsgId,
				progressText,
				buildCancelKeyboard(),
				{ retries: 1, timeoutMs: 10000 }
			);
		}

		// Upload to storage channel when chunk size limit is reached
		if (currentChunkBytes >= maxChunkSizeBytes) {
			const partBuffer = Buffer.concat(currentChunkBuffers);
			const partFilename = `part_${String(partNumber).padStart(3, "0")}`;

			console.log(`Uploading chunk #${partNumber} to channel (${formatBytes(partBuffer.length)})...`);
			const uploadResult = await uploadPartWithRetry(
				storageConfig.botToken,
				storageChannelId,
				partBuffer,
				partFilename,
				3,
				storageConfig.platform
			);

			if (!uploadResult.success) {
				const detail = uploadResult.error || "Unknown error";
				let hint = "";
				if (detail.includes("413") || detail.includes("Too Large")) {
					hint = `\n💡 Hint: Chunk size (${chunkSizeMb}MB) is too large for Bale server. Please reduce chunk size using /chunk 25 or /chunk 30.`;
				}
				const errorMsg = `❌ Uploading chunk #${partNumber} to channel failed after 3 retries.\n\n⚠️ Bot API server error:\n${detail}${hint}\n\nDownload process cancelled.`;
				console.error(errorMsg);
				await editPlatformMessage(apiBase, botToken, userChatId, progressMsgId, errorMsg);
				process.exit(1);
			}

			parts.push({
				part: partNumber,
				file_id: uploadResult.file_id,
				...(uploadResult.file_path ? { file_path: uploadResult.file_path } : {}),
				size: partBuffer.length,
			});

			partNumber++;
			currentChunkBuffers = [];
			currentChunkBytes = 0;
		}
	}

	// End of stream: add final cipher block if encrypted
	if (isEncryptionEnabled && streamCipher) {
		const finalBlock = streamCipher.final();
		if (finalBlock.length > 0) {
			currentChunkBuffers.push(finalBlock);
			currentChunkBytes += finalBlock.length;
		}
	}

	// Upload remaining bytes as final part
	if (currentChunkBytes > 0) {
		const partBuffer = Buffer.concat(currentChunkBuffers);
		const partFilename = `part_${String(partNumber).padStart(3, "0")}`;

		console.log(`Uploading final chunk #${partNumber} to channel (${formatBytes(partBuffer.length)})...`);
		const uploadResult = await uploadPartWithRetry(
			storageConfig.botToken,
			storageChannelId,
			partBuffer,
			partFilename,
			3,
			storageConfig.platform
		);

		if (!uploadResult.success) {
			const detail = uploadResult.error || "Unknown error";
			let hint = "";
			if (detail.includes("413") || detail.includes("Too Large")) {
				hint = `\n💡 Hint: Chunk size is too large for Bale server. Please reduce chunk size using /chunk 25.`;
			}
			const errorMsg = `❌ Uploading final chunk #${partNumber} to channel failed.\n\n⚠️ Bot API server error:\n${detail}${hint}\n\nProcess cancelled.`;
			console.error(errorMsg);
			await editPlatformMessage(apiBase, botToken, userChatId, progressMsgId, errorMsg);
			process.exit(1);
		}

		parts.push({
			part: partNumber,
			file_id: uploadResult.file_id,
			...(uploadResult.file_path ? { file_path: uploadResult.file_path } : {}),
			size: partBuffer.length,
		});
	}

	console.log(`Downloaded and uploaded ${parts.length} chunks successfully.`);

	// حذف دکمه کنسل از پیام پیشرفت پس از اتمام موفق
	await editPlatformMessage(
		apiBase,
		botToken,
		userChatId,
		progressMsgId,
		`✅ Stream complete.\n📦 Total parts: ${parts.length}\n💾 Size: ${formatBytes(totalDownloadedBytes)}`
	);

	// Create manifest
	const manifest = {
		platform,
		storage_platform: storageConfig.platform,
		original_filename: filename,
		total_size: totalDownloadedBytes,
		chunk_size_mb: chunkSizeMb,
		total_parts: parts.length,
		encrypted: isEncryptionEnabled,
		parts: parts,
		created_at: new Date().toISOString(),
	};

	const manifestJson = JSON.stringify(manifest, null, 2);
	const manifestBuffer = isEncryptionEnabled
		? encryptAes(manifestJson, secret)
		: Buffer.from(manifestJson, "utf-8");

	// Generate encrypted filename with .self extension
	const manifestFilename = isEncryptionEnabled
		? encryptFilename(filename, secret)
		: `${filename}.self`;

	console.log(`Sending manifest file (${manifestFilename}) to user...`);

	try {
		const formData = new FormData();
		formData.append("chat_id", userChatId);
		formData.append(
			"caption",
			`✅ Stream complete.\n` +
			`📦 Chunks: ${parts.length}\n` +
			`💾 Size: ${formatBytes(totalDownloadedBytes)}`
		);
		formData.append(
			"document",
			new Blob([manifestBuffer], { type: "application/octet-stream" }),
			manifestFilename
		);

		await fetch(getBotApiUrl(apiBase, botToken, "sendDocument"), {
			method: "POST",
			body: formData,
		});
	} catch (err) {
		console.error("خطا در ارسال فایل مانیفست نهایی:", err.message);
	}

	// پاکسازی فایل‌های موقت ریپازیتوری/دانلود در پایان فرآیند
	cleanupTempFiles();
}

export {
	runDownloader,
	uploadPartWithRetry,
	formatBytes,
	formatSeconds,
	extractFilename,
	parseContentRange,
	downloadFileToPath,
	resolveStorageConfig,
	loadConfig,
	resolveDownloadUrl,
	isGitRepoUrl,
};

if (process.argv[1] && process.argv[1].endsWith("stream_downloader.js")) {
	runDownloader().catch((err) => {
		console.error("خطای غیرمنتظره در دانلودر استریم:", err);
		process.exit(1);
	});
}
