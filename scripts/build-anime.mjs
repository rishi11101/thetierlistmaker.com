/* Build the anime catalog: the most POPULAR titles from Jikan (the unofficial
 * MyAnimeList API — free, keyless, CORS-open), posters optimized to self-hosted
 * WebP thumbnails.
 *
 * Run:  node scripts/build-anime.mjs
 * Test: PAGES=2 node scripts/build-anime.mjs
 *
 * Output:
 *   public/img/anime/<mal_id>.webp
 *   public/data/anime.json   → [{ name, image }]
 *
 * Two UX choices, so users find the show they mean:
 *   • Sort by POPULARITY (member count), which surfaces the recognizable entry
 *     points (the original series) rather than the highest-scored side entries.
 *   • FRANCHISE-DEDUPE: collapse season/part/cour/sequel variants into one entry
 *     ("Attack on Titan Season 3 Part 2" → "Attack on Titan"), keeping the most
 *     popular (first-seen) as canonical. The stripping is deliberately
 *     conservative — it only removes explicit season/part/final/roman-numeral
 *     suffixes, so distinct works that merely share a base word (Fate/Zero vs
 *     Fate/stay night) are NOT merged.
 *
 * Jikan allows ~3 req/s; we page through /top/anime with a delay between pages.
 */
import path from "node:path";
import { ROOT, fetchJson, saveThumb, pool, ensureDir, writeJson, pruneDir, sleep } from "./lib.mjs";

const IMG_DIR = path.join(ROOT, "public/img/anime");
const DATA_FILE = path.join(ROOT, "public/data/anime.json");
// 25 raw/page. We over-fetch because dedupe collapses the list; ~25 pages →
// ~500 clean franchises.
const PAGES = Number(process.env.PAGES || 25);

// Reduce a title to a franchise key by stripping trailing season/sequel markers.
// Conservative on purpose (see file header). Applied repeatedly so stacked
// suffixes ("… Final Season - The Final Chapters") fully collapse.
function franchiseKey(title) {
	let s = title.toLowerCase().trim();
	// Drop format tags like "(TV)"/"(OVA)", then flatten punctuation to spaces so
	// keys match regardless of "/", ":", "-" etc. ("Re:Zero" vs "Re Zero"). Display
	// names keep their original punctuation — this only affects the match key.
	s = s.replace(/\s*\((tv|ona|ova|movie|special)\)\s*$/i, "");
	s = s.replace(/[^a-z0-9]+/g, " ").trim();
	let prev;
	do {
		prev = s;
		// "… Season", "… Season 2", "… 3rd Season", "… Final Season", "… Season 2 Part 1"
		s = s
			.replace(/\s+(the\s+)?(final\s+)?(\d+(st|nd|rd|th)\s+)?season(\s+\d+)?(\s+(part|cour)\s+\d+)?$/, "")
			.trim();
		// "… Part 2", "… Cour 2"
		s = s.replace(/\s+(part|cour)\s+\d+$/, "").trim();
		// "… Final Chapter(s)/Arc"
		s = s.replace(/\s+(the\s+)?final\s+(chapter|chapters|arc)$/, "").trim();
		// trailing roman-numeral sequel: "Overlord IV", "Mob Psycho 100 II"
		s = s.replace(/\s+(ii|iii|iv|v|vi|vii|viii|ix|x)$/, "").trim();
	} while (s !== prev && s.length > 1);
	return s;
}

async function main() {
	await ensureDir(IMG_DIR);
	const seen = new Set();
	const entries = [];

	for (let page = 1; page <= PAGES; page++) {
		process.stdout.write(`\rFetching popular anime page ${page}/${PAGES}…   `);
		let data;
		try {
			data = await fetchJson(`https://api.jikan.moe/v4/top/anime?filter=bypopularity&page=${page}`);
		} catch (err) {
			// One flaky page shouldn't sink the run — over-fetch + dedupe absorb it.
			console.warn(`\n  page ${page} failed (${err.message}); skipping.`);
			await sleep(1000);
			continue;
		}
		for (const a of data.data ?? []) {
			const name = a.title_english || a.title;
			if (!name) continue;
			const key = franchiseKey(name);
			if (seen.has(key)) continue; // first-seen = most popular = canonical
			const image = a.images?.webp?.image_url || a.images?.jpg?.image_url;
			if (!image) continue;
			seen.add(key);
			entries.push({ id: a.mal_id, name, src: image });
		}
		await sleep(400); // stay under Jikan's ~3 req/s
	}
	process.stdout.write("\n");

	console.log(`Downloading ${entries.length} posters → ${path.relative(ROOT, IMG_DIR)}`);
	const catalog = [];
	const { ok, fail } = await pool(
		entries,
		async (e) => {
			const out = path.join(IMG_DIR, `${e.id}.webp`);
			// Posters are portrait; cover-crop to a square, biased to the top so the
			// character/art is kept over the title bar.
			const done = await saveThumb(e.src, out, { fit: "cover", position: "top" });
			if (done) catalog.push({ id: e.id, name: e.name, image: `/img/anime/${e.id}.webp` });
			return done;
		},
		8
	);

	// Preserve popularity order (entries were collected most-popular-first).
	const order = new Map(entries.map((e, i) => [e.id, i]));
	catalog.sort((a, b) => order.get(a.id) - order.get(b.id));
	await writeJson(DATA_FILE, catalog.map(({ name, image }) => ({ name, image })));

	// Drop thumbnails left over from a previous catalog build (e.g. the old
	// score-sorted set) so the repo only ships images the catalog references.
	const keep = new Set(catalog.map((c) => `${c.id}.webp`));
	const pruned = await pruneDir(IMG_DIR, keep);

	console.log(
		`Done. ${ok} images ok, ${fail} failed, ${pruned} orphans pruned. Catalog: ${catalog.length} entries → ${path.relative(
			ROOT,
			DATA_FILE
		)}`
	);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
