import { describe, it } from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	scrapeTelegramChannel,
	sendToBale,
	sendToTelegram,
	loadData,
	saveData,
} from "../scripts/scrape.js";
import {
	encryptAes,
	decryptAes,
	createStreamCipher,
	createStreamDecipher,
	encryptFilename,
	decryptFilename,
} from "../scripts/crypto.js";
import {
	formatBytes,
	formatSeconds,
	extractFilename,
	parseContentRange,
	downloadFileToPath,
	uploadPartWithRetry,
	resolveDownloadUrl,
	isGitRepoUrl,
	resolveStorageConfig,
} from "../scripts/stream_downloader.js";
import { scrapeLatestMessages, resolveChannelInput, resolveProtectedConfig } from "../scripts/worker_manager.js";
import { decryptFile, encryptFile } from "../scripts/manage_data.js";
import unifiedWorker, { resolvePlatformConfig, isEncryptedToken } from "../src/worker.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

describe("scrapeTelegramChannel", () => {
	function makeMessageHtml(id, text) {
		return `<div class="tgme_widget_message_bubble"><div class="tgme_widget_message" data-post="durov/${id}">` +
			`<time datetime="2026-01-01T00:00:${String(id % 60).padStart(2, "0")}+00:00"></time>` +
			`<div class="tgme_widget_message_text">${text}</div></div></div>`;
	}

	async function withMockFetch(handler, fn) {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = handler;
		try {
			return await fn();
		} finally {
			globalThis.fetch = originalFetch;
		}
	}

	it("returns empty array for empty channel name", async () => {
		const result = await scrapeTelegramChannel("", 50);
		assert.deepStrictEqual(result.messages, []);
		assert.strictEqual(result.latestId, 50);
	});

	it("correctly scrapes and parses a public channel", async () => {
		const html = makeMessageHtml(101, "newer") + makeMessageHtml(100, "older");
		await withMockFetch(async (url) => {
			assert.ok(String(url).includes("https://t.me/s/durov"));
			return { ok: true, text: async () => html };
		}, async () => {
			const result = await scrapeTelegramChannel("durov", 0);
			assert.strictEqual(result.messages.length, 2);
			assert.strictEqual(result.latestId, 101);
			const firstMsg = result.messages[0];
			assert.strictEqual(firstMsg.channel, "@durov");
			assert.strictEqual(firstMsg.message_id, 101);
			assert.strictEqual(firstMsg.link, "https://t.me/durov/101");
			assert.strictEqual(firstMsg.text, "newer");
			assert.ok(result.messages[0].message_id > result.messages[1].message_id);
		});
	});

	it("filters messages strictly greater than lastMessageId", async () => {
		const html = makeMessageHtml(103, "three") + makeMessageHtml(102, "two") + makeMessageHtml(101, "one");
		await withMockFetch(async () => ({ ok: true, text: async () => html }), async () => {
			const initial = await scrapeTelegramChannel("durov", 0);
			assert.strictEqual(initial.latestId, 103);

			const updated = await scrapeTelegramChannel("durov", initial.latestId);
			assert.strictEqual(updated.messages.length, 0);
			assert.strictEqual(updated.latestId, initial.latestId);
		});
	});

	it("correctly scrapes latest N messages with pagination using scrapeLatestMessages (newest first)", async () => {
		const pageOne = Array.from({ length: 10 }, (_, i) => makeMessageHtml(120 - i, `p1-${i}`)).join("");
		const pageTwo = Array.from({ length: 10 }, (_, i) => makeMessageHtml(110 - i, `p2-${i}`)).join("");

		await withMockFetch(async (url) => {
			const html = String(url).includes("?before=111") ? pageTwo : pageOne;
			return { ok: true, text: async () => html };
		}, async () => {
			const messages = await scrapeLatestMessages("durov", 30);
			assert.strictEqual(messages.length, 20);
			assert.strictEqual(messages[0].message_id, 120);
			assert.strictEqual(messages[messages.length - 1].message_id, 101);
			assert.strictEqual(messages[0].channel, "@durov");
			assert.ok(messages[0].message_id >= messages[messages.length - 1].message_id);
		});
	});
});

describe("Crypto: AES-256-CBC, Stream Cipher & Filename Encryption", () => {
	const secret = "TestSecretKey_123456";
	const sampleData = JSON.stringify({ hello: "سلام دنیا", numbers: [1, 2, 3] });

	it("encrypts data with random 16-byte IV at the beginning", () => {
		const enc1 = encryptAes(sampleData, secret);
		const enc2 = encryptAes(sampleData, secret);

		assert.ok(Buffer.isBuffer(enc1));
		assert.ok(enc1.length > 16);
		assert.notDeepStrictEqual(enc1.subarray(0, 16), enc2.subarray(0, 16));
		assert.notDeepStrictEqual(enc1, enc2);
	});

	it("correctly decrypts encrypted payload", () => {
		const encrypted = encryptAes(sampleData, secret);
		const decrypted = decryptAes(encrypted, secret);
		assert.strictEqual(decrypted.toString("utf-8"), sampleData);
	});

	it("supports continuous stream encryption across multiple parts", () => {
		const { cipher, iv } = createStreamCipher(secret);

		const rawPart1 = Buffer.from("بخشی از فایل حجیم شماره یک - ");
		const rawPart2 = Buffer.from("بخشی از فایل حجیم شماره دو - ");
		const rawPart3 = Buffer.from("پایان فایل بزرگ!");

		// پارت اول شامل IV تصادفی در ابتداست
		const encPart1 = Buffer.concat([iv, cipher.update(rawPart1)]);
		const encPart2 = cipher.update(rawPart2);
		const encPart3 = Buffer.concat([cipher.update(rawPart3), cipher.final()]);

		// بازسازی کل فایل با الحاق پارت‌ها
		const fullEncrypted = Buffer.concat([encPart1, encPart2, encPart3]);
		const extractedIv = fullEncrypted.subarray(0, 16);
		const ciphertext = fullEncrypted.subarray(16);

		const decipher = createStreamDecipher(secret, extractedIv);
		const recovered = Buffer.concat([decipher.update(ciphertext), decipher.final()]);

		const originalCombined = Buffer.concat([rawPart1, rawPart2, rawPart3]);
		assert.deepStrictEqual(recovered, originalCombined);
	});

	it("encrypts and decrypts filenames with .self extension", () => {
		const filename = "my_video_archive.mp4";
		const encryptedName = encryptFilename(filename, secret);

		assert.ok(encryptedName.endsWith(".self"));
		assert.ok(!encryptedName.includes(filename));

		const decryptedName = decryptFilename(encryptedName, secret);
		assert.strictEqual(decryptedName, filename);
	});
});

describe("Downloader Helper Functions", () => {
	it("always resolves Bale as the chunk storage destination", () => {
		const env = {
			BALE_BOT_TOKEN: "bale-storage-token",
			BOT_TOKEN: "telegram-chat-token",
			BALE_STORAGE_CHANNEL_ID: "bale-storage-channel",
			TELEGRAM_STORAGE_CHANNEL_ID: "telegram-storage-channel",
		};
		const config = {
			bale_storage_channel_id: "bale-config-channel",
			telegram_storage_channel_id: "telegram-config-channel",
		};

		for (const sourcePlatform of ["telegram", "bale"]) {
			const storage = resolveStorageConfig(sourcePlatform, env, config);
			assert.strictEqual(storage.platform, "bale");
			assert.strictEqual(storage.apiBase, "https://tapi.bale.ai");
			assert.strictEqual(storage.botToken, "bale-storage-token");
			assert.strictEqual(storage.channelId, "bale-storage-channel");
		}

		const configFallback = resolveStorageConfig("telegram", { BALE_BOT_TOKEN: "bale-token" }, config);
		assert.strictEqual(configFallback.channelId, "bale-config-channel");
	});

	it("correctly formats bytes", () => {
		assert.strictEqual(formatBytes(0), "0 B");
		assert.strictEqual(formatBytes(1024), "1 KB");
		assert.strictEqual(formatBytes(1048576 * 20), "20 MB");
	});

	it("correctly formats seconds", () => {
		assert.strictEqual(formatSeconds(0), "00:00");
		assert.strictEqual(formatSeconds(65), "01:05");
		assert.strictEqual(formatSeconds(3600), "60:00");
	});

	it("correctly extracts filename from url or content-disposition", () => {
		const url = "https://example.com/files/document.pdf?dl=1";
		assert.strictEqual(extractFilename(url, null), "document.pdf");

		const header = 'attachment; filename="custom_file.zip"';
		assert.strictEqual(extractFilename(url, header), "custom_file.zip");
	});

	it("identifies Git and GitHub repository URLs", () => {
		assert.strictEqual(isGitRepoUrl("https://github.com/expressjs/express"), true);
		assert.strictEqual(isGitRepoUrl("https://github.com/torvalds/linux.git"), true);
		assert.strictEqual(isGitRepoUrl("https://gitlab.com/owner/project.git"), true);
		assert.strictEqual(isGitRepoUrl("https://example.com/file.zip"), false);
		assert.strictEqual(isGitRepoUrl(""), false);
	});

	it("resolves and decrypts AES-encrypted download URLs", () => {
		const secret = "TestSecretForUrls";
		const directUrl = "https://example.com/movie.mp4";
		assert.strictEqual(resolveDownloadUrl(directUrl, secret), directUrl);

		const encBuf = encryptAes(directUrl, secret);
		const hexCipher = encBuf.toString("hex");
		const aesPrefixed = "aes:" + hexCipher;

		assert.strictEqual(resolveDownloadUrl(hexCipher, secret), directUrl);
		assert.strictEqual(resolveDownloadUrl(aesPrefixed, secret), directUrl);

		// Timestamped payload (Anti-Replay format) should also resolve
		const ts = Math.floor(Date.now() / 1000);
		const tsCipher = "aes:" + encryptAes(`${ts}:${directUrl}`, secret).toString("hex");
		assert.strictEqual(resolveDownloadUrl(tsCipher, secret), directUrl);
	});

	it("retries upload 3 times on network failure and handles success", async () => {
		const originalFetch = globalThis.fetch;
		let callCount = 0;

		globalThis.fetch = async () => {
			callCount++;
			if (callCount < 3) {
				return { ok: false, status: 500, text: async () => "Internal Error" };
			}
			return {
				ok: true,
				json: async () => ({
					ok: true,
					result: {
						message_id: 12345,
						document: { file_id: "bale_file_id_999" },
					},
				}),
			};
		};

		try {
			const res = await uploadPartWithRetry("token", "channel_id", Buffer.from("test"), "part_1", 3);
			assert.strictEqual(callCount, 3);
			assert.strictEqual(res.success, true);
			assert.strictEqual(res.file_id, "bale_file_id_999");
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("captures detailed error when all retries fail", async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = async () => {
			return { ok: false, status: 413, text: async () => '{"ok":false,"error_code":413,"description":"Request Entity Too Large"}' };
		};

		try {
			const res = await uploadPartWithRetry("token", "channel_id", Buffer.from("test"), "part_1", 2);
			assert.strictEqual(res.success, false);
			assert.ok(res.error.includes("413"));
			assert.ok(res.error.includes("Request Entity Too Large"));
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it("uploads a chunk through Bale API for Bale storage", async () => {
		const originalFetch = globalThis.fetch;
		let requestUrl = "";
		let uploadedChatId = "";
		globalThis.fetch = async (url, init) => {
			requestUrl = String(url);
			uploadedChatId = init.body.get("chat_id");
			return {
				ok: true,
				json: async () => ({
					ok: true,
					result: { message_id: 123, document: { file_id: "bale-chunk-id" } },
				}),
			};
		};

		try {
			const result = await uploadPartWithRetry(
				"bale-token",
				"bale-storage-channel",
				Buffer.from("chunk-data"),
				"part_001",
				1,
				"bale"
			);
			assert.strictEqual(requestUrl, "https://tapi.bale.ai/botbale-token/sendDocument");
			assert.strictEqual(uploadedChatId, "bale-storage-channel");
			assert.strictEqual(result.file_id, "bale-chunk-id");
			assert.strictEqual(result.file_path, undefined);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});
});

describe("downloadFileToPath resumable direct downloads", () => {
	function makeFailingStream(chunks, errorMessage = "terminated") {
		let index = 0;
		return new ReadableStream({
			pull(controller) {
				if (index < chunks.length) {
					controller.enqueue(new TextEncoder().encode(chunks[index++]));
				} else {
					controller.error(new TypeError(errorMessage));
				}
			},
		});
	}

	function makeChunkStream(chunks) {
		let index = 0;
		return new ReadableStream({
			pull(controller) {
				if (index < chunks.length) {
					controller.enqueue(new TextEncoder().encode(chunks[index++]));
				} else {
					controller.close();
				}
			},
		});
	}

	it("parses Content-Range headers", () => {
		assert.deepStrictEqual(parseContentRange("bytes 10-19/100"), { start: 10, end: 19, total: 100 });
		assert.deepStrictEqual(parseContentRange("bytes 10-19/*"), { start: 10, end: 19, total: 0 });
		assert.strictEqual(parseContentRange("invalid"), null);
	});

	it("resumes with HTTP Range after mid-stream termination", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-resume-"));
		const dest = path.join(tmpDir, "archive.bin");
		const originalFetch = globalThis.fetch;
		const calls = [];
		const firstPart = "hello ";
		const secondPart = "world";

		globalThis.fetch = async (url, init) => {
			calls.push({ url: String(url), headers: init.headers });
			if (calls.length === 1) {
				return new Response(makeFailingStream([firstPart]), {
					status: 200,
					headers: { "content-length": String(firstPart.length + secondPart.length) },
				});
			}
			assert.strictEqual(init.headers.Range, `bytes=${firstPart.length}-`);
			return new Response(makeChunkStream([secondPart]), {
				status: 206,
				headers: {
					"content-length": String(secondPart.length),
					"content-range": `bytes ${firstPart.length}-${firstPart.length + secondPart.length - 1}/${firstPart.length + secondPart.length}`,
				},
			});
		};

		try {
			const result = await downloadFileToPath("https://example.com/archive.bin", dest, {
				retries: 3,
				retryDelayMs: 0,
				idleTimeoutMs: 10000,
			});
			assert.strictEqual(calls.length, 2);
			assert.strictEqual(result.attempts, 2);
			assert.strictEqual(result.filename, "archive.bin");
			assert.strictEqual(result.totalSize, 11);
			assert.strictEqual(result.receivedBytes, 11);
			assert.strictEqual(fs.readFileSync(dest, "utf8"), "hello world");
		} finally {
			globalThis.fetch = originalFetch;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("restarts from zero when the server ignores Range", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-restart-"));
		const dest = path.join(tmpDir, "file.txt");
		const originalFetch = globalThis.fetch;
		let callCount = 0;

		globalThis.fetch = async (_url, init) => {
			callCount++;
			if (callCount === 1) {
				return new Response(makeFailingStream(["abc"]), {
					status: 200,
					headers: { "content-length": "6" },
				});
			}
			assert.strictEqual(init.headers.Range, "bytes=3-");
			return new Response(makeChunkStream(["abcdef"]), {
				status: 200,
				headers: { "content-length": "6" },
			});
		};

		try {
			const result = await downloadFileToPath("https://example.com/file.txt", dest, {
				retries: 3,
				retryDelayMs: 0,
				idleTimeoutMs: 10000,
			});
			assert.strictEqual(callCount, 2);
			assert.strictEqual(result.totalSize, 6);
			assert.strictEqual(fs.readFileSync(dest, "utf8"), "abcdef");
		} finally {
			globalThis.fetch = originalFetch;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("fails immediately on non-retryable HTTP errors", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dl-404-"));
		const dest = path.join(tmpDir, "missing.bin");
		const originalFetch = globalThis.fetch;
		let callCount = 0;

		globalThis.fetch = async () => {
			callCount++;
			return new Response(null, { status: 404, statusText: "Not Found" });
		};

		try {
			await assert.rejects(
				() => downloadFileToPath("https://example.com/missing.bin", dest, { retries: 3, retryDelayMs: 0 }),
				/404/
			);
			assert.strictEqual(callCount, 1);
		} finally {
			globalThis.fetch = originalFetch;
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("loadData and saveData with encryption and switches", () => {
	const secret = "TestSecretForDataJson";
	const tempTestFile = path.join(__dirname, "..", "data", "test_temp_data.json");

	it("correctly loads, updates and saves data encrypted with AES", () => {
		try {
			const testConfig = {
				workflow_enabled: true,
				telegram_enabled: false,
				bale_enabled: true,
				encryption_enabled: true,
				chunk_size_mb: 50,
				bale_storage_channel_id: "test_channel",
				telegram_storage_channel_id: "tg_test_channel",
				target_channels: ["durov"],
			};

			saveData(testConfig, secret, tempTestFile);

			const rawFile = fs.readFileSync(tempTestFile);
			assert.throws(() => {
				JSON.parse(rawFile.toString("utf-8"));
			});

			const loaded = loadData(secret, tempTestFile);
			assert.strictEqual(loaded.workflow_enabled, true);
			assert.strictEqual(loaded.telegram_enabled, false);
			assert.strictEqual(loaded.bale_enabled, true);
			assert.strictEqual(loaded.chunk_size_mb, 50);
			assert.strictEqual(loaded.bale_storage_channel_id, "test_channel");
			assert.strictEqual(loaded.telegram_storage_channel_id, "tg_test_channel");
			assert.deepStrictEqual(loaded.target_channels, ["durov"]);
		} finally {
			if (fs.existsSync(tempTestFile)) {
				fs.unlinkSync(tempTestFile);
			}
		}
	});
});

describe("resolveChannelInput", () => {
	const secret = "MyChannelTestSecret123";

	it("returns empty string for null or empty input", () => {
		assert.strictEqual(resolveChannelInput("", secret), "");
		assert.strictEqual(resolveChannelInput(null, secret), "");
		assert.strictEqual(resolveChannelInput(undefined, secret), "");
	});

	it("correctly handles plain channel name with or without @", () => {
		assert.strictEqual(resolveChannelInput("@durov", secret), "durov");
		assert.strictEqual(resolveChannelInput("durov", secret), "durov");
		assert.strictEqual(resolveChannelInput("  @telegram_news  ", secret), "telegram_news");
	});

	it("correctly decrypts AES encrypted channel with aes: prefix", () => {
		const original = "super_secret_channel";
		const encrypted = encryptAes(original, secret);
		const cipherText = "aes:" + encrypted.toString("hex");

		const resolved = resolveChannelInput(cipherText, secret);
		assert.strictEqual(resolved, original);
	});

	it("correctly decrypts AES encrypted channel without aes: prefix (raw hex)", () => {
		const original = "hidden_channel";
		const encrypted = encryptAes(original, secret);
		const rawHex = encrypted.toString("hex");

		const resolved = resolveChannelInput(rawHex, secret);
		assert.strictEqual(resolved, original);
	});

	it("falls back to plain string if key is invalid or absent", () => {
		assert.strictEqual(resolveChannelInput("@some_channel", ""), "some_channel");
	});
});

describe("decryptFile and encryptFile", () => {
	const secret = "FileCryptoSecretKey999";
	const tmpDir = path.join(__dirname, "..", "data", "test_tmp");

	it("encrypts and decrypts files with automatic extension deduction", () => {
		if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

		const sampleData = JSON.stringify([
			{
				channel: "@durov",
				total_messages: 1,
				children: [{ message_id: 1, text: "سلام دنیا" }],
			},
		], null, 2);
		const testFile = path.join(tmpDir, "sample.json");
		const messagesRawFile = path.join(tmpDir, "messages");

		try {
			// ۱. ساخت فایل نمونه
			fs.writeFileSync(testFile, sampleData, "utf-8");

			// ۲. رمزنگاری فایل
			const encFile = encryptFile(testFile, null, secret);
			assert.strictEqual(encFile, `${testFile}.enc`);
			assert.ok(fs.existsSync(encFile));

			// ۳. رمزگشایی به نام فایل دیگر
			const customOut = path.join(tmpDir, "recovered.json");
			decryptFile(encFile, customOut, secret);
			assert.ok(fs.existsSync(customOut));
			assert.strictEqual(fs.readFileSync(customOut, "utf-8"), sampleData);

			// ۴. تست رمزگشایی فایل messages اسکرپر (بدون پسوند)
			const encMessages = encryptAes(sampleData, secret);
			fs.writeFileSync(messagesRawFile, encMessages);

			const autoOut = decryptFile(messagesRawFile, null, secret);
			assert.strictEqual(autoOut, path.join(tmpDir, "messages.json"));
			assert.ok(fs.existsSync(autoOut));
			assert.strictEqual(fs.readFileSync(autoOut, "utf-8"), sampleData);
		} finally {
			if (fs.existsSync(tmpDir)) {
				fs.rmSync(tmpDir, { recursive: true, force: true });
			}
		}
	});
});

describe("resolveProtectedConfig (Security checks for bale_enabled & workflow_enabled)", () => {
	const secret = "SecureAesSecretKey777";
	const now = Math.floor(Date.now() / 1000);
	
	function makeTimestamped(val) {
		return "aes:" + encryptAes(`${now}:${val}`, secret).toString("hex");
	}

	it("returns isProtected: false for non-protected configuration keys", () => {
		const res = resolveProtectedConfig("encryption_enabled", "true", secret);
		assert.strictEqual(res.isProtected, false);
	});

	it("rejects unencrypted plaintext values for protected keys", () => {
		const res1 = resolveProtectedConfig("bale_enabled", "false", secret);
		assert.strictEqual(res1.isProtected, true);
		assert.strictEqual(res1.ok, false);
		assert.strictEqual(res1.error, "unencrypted");

		const res2 = resolveProtectedConfig("workflow_enabled", "toggle", secret);
		assert.strictEqual(res2.isProtected, true);
		assert.strictEqual(res2.ok, false);
		assert.strictEqual(res2.error, "unencrypted");
	});

	it("rejects ciphertexts with invalid secret key", () => {
		const encrypted = makeTimestamped("false");
		const res = resolveProtectedConfig("bale_enabled", encrypted, "wrong_secret");
		assert.strictEqual(res.isProtected, true);
		assert.strictEqual(res.ok, false);
		assert.strictEqual(res.error, "decrypt_failed");
	});

	it("rejects encrypted values missing timestamp", () => {
		const encrypted = "aes:" + encryptAes("invalid_value", secret).toString("hex");
		const res = resolveProtectedConfig("bale_enabled", encrypted, secret);
		assert.strictEqual(res.isProtected, true);
		assert.strictEqual(res.ok, false);
		assert.strictEqual(res.error, "missing_timestamp");
	});

	it("rejects encrypted values with expired timestamp", () => {
		const oldTs = now - 400; // > 300 seconds (5 min)
		const encrypted = "aes:" + encryptAes(`${oldTs}:false`, secret).toString("hex");
		const res = resolveProtectedConfig("bale_enabled", encrypted, secret);
		assert.strictEqual(res.isProtected, true);
		assert.strictEqual(res.ok, false);
		assert.strictEqual(res.error, "expired");
	});

	it("successfully decrypts and validates encrypted true, false, toggle (with timestamp)", () => {
		// false with timestamp
		const encFalse = makeTimestamped("false");
		const resFalse = resolveProtectedConfig("bale_enabled", encFalse, secret);
		assert.strictEqual(resFalse.isProtected, true);
		assert.strictEqual(resFalse.ok, true);
		assert.strictEqual(resFalse.value, false);

		// true with timestamp
		const encTrue = makeTimestamped("true");
		const resTrue = resolveProtectedConfig("workflow_enabled", encTrue, secret);
		assert.strictEqual(resTrue.isProtected, true);
		assert.strictEqual(resTrue.ok, true);
		assert.strictEqual(resTrue.value, true);

		// toggle with timestamp
		const encToggle = makeTimestamped("toggle");
		const resToggle = resolveProtectedConfig("bale_enabled", encToggle, secret);
		assert.strictEqual(resToggle.isProtected, true);
		assert.strictEqual(resToggle.ok, true);
		assert.strictEqual(resToggle.value, "toggle");

		// raw hex without aes: prefix but with timestamp
		const rawHex = encryptAes(`${now}:0`, secret).toString("hex");
		const resRaw = resolveProtectedConfig("workflow_enabled", rawHex, secret);
		assert.strictEqual(resRaw.isProtected, true);
		assert.strictEqual(resRaw.ok, true);
		assert.strictEqual(resRaw.value, false);
	});
});

describe("Unified Worker platform detection", () => {
	it("resolves platform configuration and admin chat IDs", () => {
		const env = {
			BOT_TOKEN: "tg-token",
			BALE_BOT_TOKEN: "bale-token",
			ADMIN_CHAT_ID_TELEGRAM: "111",
			ADMIN_CHAT_ID_BALE: "222",
			ADMIN_CHAT_ID: "999",
		};
		const tg = resolvePlatformConfig(env, "telegram");
		assert.strictEqual(tg.apiBase, "https://api.telegram.org");
		assert.strictEqual(tg.botToken, "tg-token");
		assert.strictEqual(tg.adminChatId, "111");

		const bale = resolvePlatformConfig(env, "bale");
		assert.strictEqual(bale.apiBase, "https://tapi.bale.ai");
		assert.strictEqual(bale.botToken, "bale-token");
		assert.strictEqual(bale.adminChatId, "222");

		const fallback = resolvePlatformConfig({ BOT_TOKEN: "tg-fallback", ADMIN_CHAT_ID: "333" }, "bale");
		assert.strictEqual(fallback.botToken, "tg-fallback");
		assert.strictEqual(fallback.adminChatId, "333");
		assert.strictEqual(resolvePlatformConfig(env, "unknown"), null);
	});

	it("validates encrypted tokens", () => {
		assert.strictEqual(isEncryptedToken("aes:deadbeef"), true);
		assert.strictEqual(isEncryptedToken("a".repeat(32)), true);
		assert.strictEqual(isEncryptedToken("plain"), false);
		assert.strictEqual(isEncryptedToken("a".repeat(31)), false);
	});

	it("requires a valid platform query parameter for webhook POSTs", async () => {
		const ctx = { waitUntil() {} };
		const missing = await unifiedWorker.fetch(
			new Request("https://worker.example/", { method: "POST", body: "{}" }),
			{},
			ctx
		);
		assert.strictEqual(missing.status, 400);
		const invalid = await unifiedWorker.fetch(
			new Request("https://worker.example/?platform=other", { method: "POST", body: "{}" }),
			{},
			ctx
		);
		assert.strictEqual(invalid.status, 400);
	});

	it("routes Telegram and Bale /start to their own Bot API base and admin chat", async () => {
		const env = {
			BOT_TOKEN: "tg-token",
			BALE_BOT_TOKEN: "bale-token",
			ADMIN_CHAT_ID_TELEGRAM: "111",
			ADMIN_CHAT_ID_BALE: "222",
		};
		const update = (chatId) => JSON.stringify({ message: { text: "/start", chat: { id: chatId } } });

		for (const [platform, base, chatId, token] of [
			["telegram", "https://api.telegram.org", "111", "tg-token"],
			["bale", "https://tapi.bale.ai", "222", "bale-token"],
		]) {
			const calls = [];
			const originalFetch = globalThis.fetch;
			globalThis.fetch = async (url, init) => {
				calls.push({ url: String(url), body: JSON.parse(init.body) });
				return { json: async () => ({ ok: true, result: { message_id: 1 } }) };
			};
			const pending = [];
			try {
				const res = await unifiedWorker.fetch(
					new Request(`https://worker.example/?platform=${platform}`, {
						method: "POST",
						body: update(chatId),
					}),
					env,
					{ waitUntil: (p) => pending.push(p) }
				);
				assert.strictEqual(res.status, 200);
				await Promise.all(pending);
			} finally {
				globalThis.fetch = originalFetch;
			}
			assert.strictEqual(calls.length, 1);
			assert.strictEqual(calls[0].url, `${base}/bot${token}/sendMessage`);
			assert.strictEqual(String(calls[0].body.chat_id), chatId);
		}
	});
});
