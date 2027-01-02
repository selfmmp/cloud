import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { encryptAes, decryptAes } from "./crypto.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * ارسال پیام رمزنگاری‌شده به ادمین (بله یا تلگرام)
 * اگر متن رمزنگاری‌شده بیش از ۳۰۰۰ کاراکتر شد، به‌صورت سند ارسال می‌شود.
 */
async function notifyAdminEncrypted(text) {
	const secret = process.env.AES_SECRET;
	const chatId = process.env.ADMIN_CHAT_ID;
	const platform = (process.env.PLATFORM || "bale").toLowerCase();
	const baleToken = process.env.BALE_BOT_TOKEN;
	const tgToken = process.env.BOT_TOKEN;

	if (!chatId) {
		console.error("ADMIN_CHAT_ID تنظیم نشده؛ پیام نتیجه ارسال نمی‌شود.");
		return;
	}
	if (!secret) {
		console.error("AES_SECRET تنظیم نشده؛ ارسال رمزنگاری‌شده ممکن نیست.");
		return;
	}

	const encrypted = encryptAes(String(text), secret);
	const cipherHex = "aes:" + encrypted.toString("hex");

	const apiBase = platform === "telegram" ? "https://api.telegram.org" : "https://tapi.bale.ai";
	const token = platform === "telegram" ? tgToken : baleToken;
	if (!token) {
		console.error(`توکن ربات برای پلتفرم ${platform} تنظیم نشده.`);
		return;
	}

	// اگر متن کوتاه بود، به‌صورت پیام متنی بفرست
	if (cipherHex.length <= 3500) {
		try {
			await fetch(`${apiBase}/bot${token}/sendMessage`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ chat_id: chatId, text: cipherHex }),
			});
		} catch (e) {
			console.error("خطا در ارسال پیام رمزنگاری‌شده:", e.message);
		}
		return;
	}

	// در غیر این صورت به‌صورت سند
	try {
		const formData = new FormData();
		formData.append("chat_id", chatId);
		formData.append("caption", "🔒 Encrypted git push result");
		formData.append(
			"document",
			new Blob([encrypted], { type: "application/octet-stream" }),
			"git_push_result.enc"
		);
		await fetch(`${apiBase}/bot${token}/sendDocument`, {
			method: "POST",
			body: formData,
		});
	} catch (e) {
		console.error("خطا در ارسال سند رمزنگاری‌شده:", e.message);
	}
}

/**
 * رمزگشایی payload کامند /git
 * فرمت داخل محتوای رمزگشایی‌شده: <timestamp>:<repo_name>
 * (اگر repo_name خالی باشد، از env پیش‌فرض استفاده می‌شود)
 */
function resolveGitPayload(rawEncrypted, secret, maxDriftSec = 300) {
	if (!rawEncrypted) return { ok: false, error: "empty_payload" };

	let trimmed = String(rawEncrypted).trim();
	if (trimmed.startsWith("aes:")) trimmed = trimmed.slice(4).trim();

	if (!(/^[0-9a-fA-F]{32,}$/.test(trimmed) && trimmed.length % 2 === 0)) {
		return { ok: false, error: "unencrypted" };
	}
	if (!secret) return { ok: false, error: "no_secret" };

	let decryptedStr;
	try {
		decryptedStr = decryptAes(Buffer.from(trimmed, "hex"), secret).toString("utf-8").trim();
	} catch {
		return { ok: false, error: "decrypt_failed" };
	}

	const match = decryptedStr.match(/^(\d{9,13}):([\s\S]*)$/);
	if (!match) return { ok: false, error: "missing_timestamp" };

	const rawTs = parseInt(match[1], 10);
	const tsSec = rawTs > 1e11 ? Math.floor(rawTs / 1000) : rawTs;
	const drift = Math.abs(Math.floor(Date.now() / 1000) - tsSec);
	if (drift > maxDriftSec) return { ok: false, error: "expired", drift };

	return { ok: true, repoName: match[2].trim(), ts: tsSec };
}

/**
 * ساخت ریپوی جدید private در گیت‌هاب
 */
async function createRepo(repoName, token, owner) {
	const res = await fetch("https://api.github.com/user/repos", {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"Content-Type": "application/json",
			"User-Agent": "GitPushWorker",
		},
		body: JSON.stringify({
			name: repoName,
			private: true,
			description: "Created via Bot Worker Git Push",
		}),
	});
	if (res.status === 201) return { created: true };
	const text = await res.text();
	// اگر قبلاً وجود دارد (422) خطا نیست
	if (res.status === 422 && /already exists/i.test(text)) return { created: false, existed: true };
	throw new Error(`GitHub createRepo failed: ${res.status} ${text}`);
}

/**
 * کامیت و پوش محتوای زیپ به ریپو
 */
function commitAndPush(repoDir, repoFullName, token, message) {
	const remoteUrl = `https://x-access-token:${token}@github.com/${repoFullName}.git`;

	execSync(`git -C "${repoDir}" init -q`, { stdio: "pipe" });
	execSync(`git -C "${repoDir}" config user.name "github-actions[bot]"`, { stdio: "pipe" });
	execSync(`git -C "${repoDir}" config user.email "github-actions[bot]@users.noreply.github.com"`, { stdio: "pipe" });
	execSync(`git -C "${repoDir}" add -A`, { stdio: "pipe" });

	const status = execSync(`git -C "${repoDir}" status --porcelain`).toString();
	if (!status.trim()) {
		return { changed: false };
	}

	execSync(`git -C "${repoDir}" commit -q -m "${message.replace(/"/g, '\\"')}"`, { stdio: "pipe" });

	// تلاش برای همگام‌سازی با remote (اگر ریپو از قبل محتوا داشت)
	try {
		execSync(`git -C "${repoDir}" remote add origin "${remoteUrl}"`, { stdio: "pipe" });
	} catch {}
	try {
		execSync(`git -C "${repoDir}" fetch -q origin`, { stdio: "pipe" });
		execSync(`git -C "${repoDir}" rebase -q origin/main`, { stdio: "pipe" });
	} catch {
		// اگر rebase نشد (مثلاً ریپوی خالی یا شاخه main نداره)، ادامه بده
	}
	try {
		execSync(`git -C "${repoDir}" push -u origin HEAD:main`, { stdio: "pipe" });
	} catch (e) {
		// اگر شاخه پیش‌فرض master بود
		execSync(`git -C "${repoDir}" push -u origin HEAD:master`, { stdio: "pipe" });
	}

	const sha = execSync(`git -C "${repoDir}" rev-parse HEAD`).toString().trim();
	return { changed: true, sha };
}

async function main() {
	const secret = process.env.AES_SECRET;
	const ghToken = process.env.GITHUB_TOKEN;
	const rawPayload = process.env.GIT_PAYLOAD;
	const zipBase64 = process.env.GIT_ZIP_BASE64;
	const owner = process.env.GITHUB_OWNER;
	const defaultRepo = process.env.GITHUB_REPO;

	const payloadRes = resolveGitPayload(rawPayload, secret, 300);
	if (!payloadRes.ok) {
		await notifyAdminEncrypted(`❌ Git push rejected: ${payloadRes.error}`);
		process.exit(0);
	}

	const repoName = payloadRes.repoName || defaultRepo;
	if (!repoName) {
		await notifyAdminEncrypted("❌ Git push rejected: repo name is empty and no default is set.");
		process.exit(0);
	}
	if (!ghToken || !owner) {
		await notifyAdminEncrypted("❌ Git push rejected: GITHUB_TOKEN or GITHUB_OWNER is not configured.");
		process.exit(0);
	}
	if (!zipBase64) {
		await notifyAdminEncrypted("❌ Git push rejected: zip payload is missing.");
		process.exit(0);
	}

	const fullName = `${owner}/${repoName}`;
	const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gitpush_"));
	const zipPath = path.join(tmpRoot, "payload.zip");
	const extractDir = path.join(tmpRoot, "extract");
	fs.mkdirSync(extractDir, { recursive: true });

	try {
		// ۱) نوشتن زیپ base64 روی دیسک
		const zipBuf = Buffer.from(zipBase64, "base64");
		fs.writeFileSync(zipPath, zipBuf);

		// ۲) استخراج زیپ
		execSync(`unzip -o -q "${zipPath}" -d "${extractDir}"`, { stdio: "pipe" });

		// ۳) کلون ریپو (یا ساخت در صورت نبود)
		const repoDir = path.join(tmpRoot, "repo");
		let created = false;
		try {
			execSync(
				`git clone -q "https://x-access-token:${ghToken}@github.com/${fullName}.git" "${repoDir}"`,
				{ stdio: "pipe" }
			);
		} catch {
			// ریپو وجود نداره → بساز
			await createRepo(repoName, ghToken, owner);
			created = true;
			fs.mkdirSync(repoDir, { recursive: true });
		}

		if (created) {
			// ریپوی تازه‌ساخته‌شده هنوز .git نداره؛ مستقیم فایل‌ها رو کپی می‌کنیم
			fs.cpSync(extractDir, repoDir, { recursive: true });
		} else {
			// کپی محتوای استخراج‌شده روی ریپو (بدون حذف .git)
			fs.cpSync(extractDir, repoDir, { recursive: true, force: true });
		}

		const result = commitAndPush(repoDir, fullName, ghToken, "chore: push via bot worker");

		if (!result.changed) {
			await notifyAdminEncrypted(`ℹ️ Git push completed: no changes detected in ${fullName}.`);
		} else {
			await notifyAdminEncrypted(
				`✅ Git push successful\nRepo: ${fullName}\nCommit: ${result.sha}`
			);
		}
	} catch (err) {
		await notifyAdminEncrypted(`❌ Git push failed:\n${err.message}`);
	} finally {
		try {
			fs.rmSync(tmpRoot, { recursive: true, force: true });
		} catch {}
	}
}

main().catch(async (err) => {
	console.error("Unexpected error in git_push:", err);
	try {
		await notifyAdminEncrypted(`❌ Git push unexpected error:\n${err.message}`);
	} catch {}
	process.exit(1);
});