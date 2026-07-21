/* Build the Pokémon catalog: names from PokéAPI, official artwork from the
 * PokeAPI/sprites repo (served via the jsDelivr CDN for reliable bulk fetch),
 * optimized to self-hosted WebP thumbnails.
 *
 * Run:  node scripts/build-pokemon.mjs
 * Test: LIMIT=12 node scripts/build-pokemon.mjs
 *
 * Output:
 *   public/img/pokemon/<id>.webp
 *   public/data/pokemon.json   → [{ name, image }]
 */
import path from "node:path";
import { ROOT, fetchJson, saveThumb, pool, ensureDir, writeJson } from "./lib.mjs";

const IMG_DIR = path.join(ROOT, "public/img/pokemon");
const DATA_FILE = path.join(ROOT, "public/data/pokemon.json");
const LIMIT = Number(process.env.LIMIT || 1025); // national dex through Gen 9

// "deoxys-normal" → "Deoxys Normal"
const titleCase = (s) =>
	s
		.split("-")
		.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
		.join(" ");

const artUrl = (id) =>
	`https://cdn.jsdelivr.net/gh/PokeAPI/sprites@master/sprites/pokemon/other/official-artwork/${id}.png`;

async function main() {
	await ensureDir(IMG_DIR);
	console.log(`Fetching Pokémon list (limit ${LIMIT})…`);
	const list = await fetchJson(`https://pokeapi.co/api/v2/pokemon?limit=${LIMIT}`);
	const entries = list.results
		.map((r) => {
			const id = Number(r.url.split("/").filter(Boolean).pop());
			return { id, name: titleCase(r.name) };
		})
		.filter((e) => Number.isFinite(e.id) && e.id <= LIMIT);

	console.log(`Downloading ${entries.length} sprites → ${path.relative(ROOT, IMG_DIR)}`);
	const catalog = [];
	const { ok, fail } = await pool(
		entries,
		async (e) => {
			const out = path.join(IMG_DIR, `${e.id}.webp`);
			const done = await saveThumb(artUrl(e.id), out, { fit: "inside" });
			if (done) catalog.push({ id: e.id, name: e.name, image: `/img/pokemon/${e.id}.webp` });
			return done;
		},
		10
	);

	catalog.sort((a, b) => a.id - b.id);
	await writeJson(DATA_FILE, catalog.map(({ name, image }) => ({ name, image })));
	console.log(
		`Done. ${ok} images ok, ${fail} failed. Catalog: ${catalog.length} entries → ${path.relative(
			ROOT,
			DATA_FILE
		)}`
	);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
