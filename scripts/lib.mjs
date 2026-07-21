/* Shared helpers for the build-time catalog generators (Pokémon, anime).
 *
 * These run on YOUR machine, once, to produce the static catalogs the topic
 * pages ship with: optimized self-hosted WebP thumbnails in public/img/<topic>/
 * and a small JSON index in public/data/<topic>.json ([{name, image}]). The live
 * site then serves only those static files — no API calls, no proxy at runtime.
 *
 * Re-run any time to refresh a catalog (new anime, new Pokémon), then commit the
 * changed assets and push — Cloudflare Pages redeploys. Downloads are resumable:
 * an existing thumbnail is skipped, so an interrupted run continues where it left
 * off and refresh runs only fetch what's new.
 */
import { mkdir, writeFile, readdir, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

export const ROOT = path.resolve(fileURLToPath(import.meta.url), "../..");
export const UA = "thetierlistmaker.com catalog build (contact: site owner)";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Fetch JSON with retries + polite backoff on 429 (rate limit) and 5xx
 * (transient upstream/gateway errors, which Jikan throws occasionally). */
export async function fetchJson(url, { retries = 6 } = {}) {
	for (let attempt = 0; attempt < retries; attempt++) {
		try {
			const res = await fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
			if (res.status === 429 || res.status >= 500) {
				await sleep(2000 * (attempt + 1));
				continue;
			}
			if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
			return await res.json();
		} catch (err) {
			if (attempt === retries - 1) throw err;
			await sleep(1000 * (attempt + 1));
		}
	}
	throw new Error(`Failed after ${retries} attempts: ${url}`);
}

/**
 * Download one image and write an optimized WebP thumbnail. Resumable: returns
 * true immediately if the output already exists. Returns false on a failed
 * download so the caller can drop that entry from the catalog.
 *   fit "inside" → preserve aspect within size (Pokémon: square, transparent)
 *   fit "cover"  → fill a square, cropping (anime posters; position "top" keeps
 *                  the character/face rather than the title bar)
 */
export async function saveThumb(url, outPath, { size = 160, fit = "inside", position = "centre" } = {}) {
	if (existsSync(outPath)) return true;
	const res = await fetch(url, { headers: { "User-Agent": UA } });
	if (!res.ok) return false;
	const buf = Buffer.from(await res.arrayBuffer());
	await sharp(buf)
		.resize(size, size, {
			fit,
			position,
			withoutEnlargement: true,
			background: { r: 0, g: 0, b: 0, alpha: 0 },
		})
		.webp({ quality: 82, effort: 4 })
		.toFile(outPath);
	return true;
}

/** Run `worker` over `items` with bounded concurrency; tallies ok/fail. */
export async function pool(items, worker, concurrency = 8) {
	let cursor = 0,
		ok = 0,
		fail = 0,
		done = 0;
	const total = items.length;
	const runners = Array.from({ length: Math.min(concurrency, total) }, async () => {
		while (cursor < total) {
			const item = items[cursor++];
			try {
				(await worker(item)) ? ok++ : fail++;
			} catch {
				fail++;
			}
			if (++done % 100 === 0 || done === total) {
				process.stdout.write(`\r  ${done}/${total} (${ok} ok, ${fail} failed)   `);
			}
		}
	});
	await Promise.all(runners);
	process.stdout.write("\n");
	return { ok, fail };
}

export async function ensureDir(dir) {
	await mkdir(dir, { recursive: true });
}

export async function writeJson(file, data) {
	await ensureDir(path.dirname(file));
	await writeFile(file, JSON.stringify(data));
}

/** Delete files in `dir` whose names aren't in the `keep` Set. Returns count —
 * used to clear orphaned thumbnails after a catalog's contents change. */
export async function pruneDir(dir, keep) {
	let existing;
	try {
		existing = await readdir(dir);
	} catch {
		return 0;
	}
	let removed = 0;
	for (const f of existing) {
		if (!keep.has(f)) {
			await unlink(path.join(dir, f));
			removed++;
		}
	}
	return removed;
}
