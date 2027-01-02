import fs from "node:fs";
import { encryptAes, decryptAes, encryptFilename } from "./crypto.js";

/**
 * ارسال سند به ادمین (بله یا تلگرام)
 */
async function sendDocument(buffer, filename, caption = null) {
	const chatId = process.env.ADMIN_CHAT_ID;
	const platform = (process.env.PLATFORM || "bale").toLowerCase();
	const token = platform === "telegram" ? process.env.BOT_TOKEN : process.env.BALE_BOT_TOKEN;
	const apiBase = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
	if (!chatId || !token) {
		console.error("ADMIN_CHAT_ID or bot token missing.");
		return;
	}
	const formData = new FormData();
	formData.append("chat_id", chatId);
	if (caption) formData.append("caption", caption);
	formData.append("document", new Blob([buffer], { type: "application/octet-stream" }), filename);
	try {
		const res = await fetch(`${apiBase}/bot${token}/sendDocument`, { method: "POST", body: formData });
		if (!res.ok) console.error("sendDocument failed:", await res.text());
	} catch (e) {
		console.error("sendDocument network error:", e.message);
	}
}

/**
 * ارسال پیام متنی رمزنگاری‌شده (برای خطاهای کوتاه)
 */
async function notifyEncrypted(text) {
	const secret = process.env.AES_SECRET;
	const chatId = process.env.ADMIN_CHAT_ID;
	const platform = (process.env.PLATFORM || "bale").toLowerCase();
	const token = platform === "telegram" ? process.env.BOT_TOKEN : process.env.BALE_BOT_TOKEN;
	const apiBase = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
	if (!chatId || !token || !secret) return;
	const cipher = "aes:" + encryptAes(String(text), secret).toString("hex");
	try {
		await fetch(`${apiBase}/bot${token}/sendMessage`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ chat_id: chatId, text: cipher }),
		});
	} catch {}
}

/**
 * رمزگشایی و اعتبارسنجی payload زمان‌دار: <timestamp>:<query>
 */
function resolveQuery(raw, secret, maxDriftSec = 300) {
	if (!raw) return { ok: false, error: "empty" };
	let trimmed = String(raw).trim();
	if (trimmed.startsWith("aes:")) trimmed = trimmed.slice(4).trim();
	if (!(/^[0-9a-fA-F]{32,}$/.test(trimmed) && trimmed.length % 2 === 0)) {
		return { ok: false, error: "unencrypted" };
	}
	if (!secret) return { ok: false, error: "no_secret" };
	let decrypted;
	try {
		decrypted = decryptAes(Buffer.from(trimmed, "hex"), secret).toString("utf-8").trim();
	} catch {
		return { ok: false, error: "decrypt_failed" };
	}
	const m = decrypted.match(/^(\d{9,13}):([\s\S]+)$/);
	if (!m) return { ok: false, error: "missing_timestamp" };
	const ts = parseInt(m[1], 10);
	const tsSec = ts > 1e11 ? Math.floor(ts / 1000) : ts;
	const drift = Math.abs(Math.floor(Date.now() / 1000) - tsSec);
	if (drift > maxDriftSec) return { ok: false, error: "expired", drift };
	return { ok: true, query: m[2].trim() };
}

/**
 * جستجوی گوگل و استخراج نتایج با cheerio
 */
async function googleSearch(query) {
	const url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&num=10`;
	const res = await fetch(url, {
		headers: {
			"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
			"Accept-Language": "en-US,en;q=0.9",
		},
	});
	if (!res.ok) throw new Error(`Google HTTP ${res.status}`);
	const html = await res.text();
	const { load } = await import("cheerio");
	const $ = load(html);

	const results = [];
	const blocks = $("div.g, div.MjjYud");
	blocks.each((i, el) => {
		const a = $(el).find("a").first();
		const href = a.attr("href") || "";
		if (!href.startsWith("http")) return;
		const title = $(el).find("h3").first().text().trim();
		if (!title) return;
		// اسنیپت: چند انتخاب رایج
		let snippet = $(el).find("div.VwiC3b, span.aCOpRe, div.IsZvec").first().text().trim();
		if (!snippet) snippet = $(el).find("div[data-sncf]").text().trim();
		if (results.length < 10) {
			results.push({
				rank: results.length + 1,
				title,
				url: href,
				snippet: snippet.slice(0, 400),
			});
		}
	});
	return results;
}

async function main() {
	const secret = process.env.AES_SECRET;
	const raw = process.env.ENCRYPTED_QUERY;
	const r = resolveQuery(raw, secret, 300);
	if (!r.ok) {
		await notifyEncrypted(`❌ Google search rejected: ${r.error}`);
		return;
	}
	const query = r.query;
	console.log(`Searching Google for: ${query}`);
	try {
		const results = await googleSearch(query);
		const payload = {
			query,
			fetched_at: new Date().toISOString(),
			count: results.length,
			results,
		};
		const jsonStr = JSON.stringify(payload, null, 2);
		const encrypted = encryptAes(jsonStr, secret);
		// نام فایل: Google (<query>).g — نام رمزنگاری‌شده با encryptFilename (که .self می‌گذارد)؛ اینجا پسوند .g را نگه می‌داریم
		const safeName = `Google (${query.replace(/[\\/:*?"<>|]/g, "_")})`;
		// نام فایل روی دیسک: <hex>.g ; ما encryptFilename را برای سازگاری کامل استفاده نمی‌کنیم چون پسوند .self می‌دهد.
		// به‌جای آن، نام را با AES رمز می‌کنیم و هگز + پسوند .g می‌گذاریم.
		const encNameHex = encryptAes(Buffer.from(safeName, "utf-8"), secret).toString("hex");
		const filename = `${encNameHex}.g`;
		await sendDocument(encrypted, filename, "🔒 Google search results (encrypted)");
	} catch (err) {
		await notifyEncrypted(`❌ Google search failed:\n${err.message}`);
	}
}

main().catch(async (err) => {
	console.error(err);
	try { await notifyEncrypted(`❌ Google search unexpected error:\n${err.message}`); } catch {}
	process.exit(1);
});