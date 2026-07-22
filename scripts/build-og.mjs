/* build-og.mjs — generate the social share cards in public/.
 *
 * Kept as a script rather than checked-in binaries so the cards can be
 * re-rendered whenever the brand changes: the tier swatches below are the same
 * values as DEFAULT_TIERS in src/scripts/tierlist-defaults.ts.
 *
 *   npm run og
 *
 * 1200×630 is the size Facebook, X, LinkedIn and Slack all crop from cleanly,
 * and it's what og:image:width/height in Layout.astro declares.
 *
 * Each card shows a mini board whose rows hold either blank tiles (the image
 * tools) or text chips (the text-only tool), so the picture matches the page.
 */
import sharp from "sharp";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const W = 1200;
const H = 630;

const TIER_COLORS = ["#ff7a7a", "#ffb066", "#ffde68", "#9be17f"];
const TIER_LABELS = ["S", "A", "B", "C"];

// Board geometry — the mini tier list in the lower-right of the card.
const BOARD_X = 585;
const BOARD_Y = 150;
const BOARD_W = 545;
const ROW_H = 84;
const LABEL_W = 78;
const TILE = 56;
const FONT = "Segoe UI, Arial, Helvetica, sans-serif";

const esc = (s) =>
	String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Rough advance width for a text chip — good enough to lay out four short words. */
const chipWidth = (t) => Math.round(t.length * 9.2 + 26);

function renderRow(row, i) {
	const y = BOARD_Y + i * ROW_H;
	let contents = "";
	let x = BOARD_X + LABEL_W + 16;

	if (typeof row === "number") {
		// Blank tiles — stands in for image items.
		contents = Array.from({ length: row }, (_, n) => {
			const tx = x + n * (TILE + 12);
			return `<rect x="${tx}" y="${y + (ROW_H - TILE) / 2}" width="${TILE}" height="${TILE}" rx="8" fill="#f0f0f0" stroke="#e0e0e0" stroke-width="1"/>`;
		}).join("");
	} else {
		// Text chips — stands in for text items.
		contents = row
			.map((label) => {
				const w = chipWidth(label);
				const cx = x;
				x += w + 12;
				return (
					`<rect x="${cx}" y="${y + (ROW_H - TILE) / 2}" width="${w}" height="${TILE}" rx="8" fill="#f5f5f5" stroke="#e4e4e4" stroke-width="1"/>` +
					`<text x="${cx + w / 2}" y="${y + ROW_H / 2}" font-family="${FONT}" font-size="17" font-weight="500" fill="#171717" text-anchor="middle" dominant-baseline="central">${esc(label)}</text>`
				);
			})
			.join("");
	}

	return `
    <g>
      <rect x="${BOARD_X}" y="${y}" width="${BOARD_W}" height="${ROW_H}" fill="#ffffff"/>
      <rect x="${BOARD_X}" y="${y}" width="${LABEL_W}" height="${ROW_H}" fill="${TIER_COLORS[i]}"/>
      <text x="${BOARD_X + LABEL_W / 2}" y="${y + ROW_H / 2}" font-family="${FONT}"
            font-size="34" font-weight="700" fill="#171717" text-anchor="middle" dominant-baseline="central">${TIER_LABELS[i]}</text>
      ${contents}
      <line x1="${BOARD_X}" y1="${y + ROW_H}" x2="${BOARD_X + BOARD_W}" y2="${y + ROW_H}" stroke="#ebebeb" stroke-width="1"/>
    </g>`;
}

function card({ heading, headingSize = 70, lines, bullets, rows }) {
	const boardH = rows.length * ROW_H;
	return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <rect width="${W}" height="${H}" fill="#ffffff"/>

  <!-- Brand mark + wordmark -->
  <rect x="80" y="86" width="44" height="44" rx="10" fill="#171717"/>
  <text x="102" y="108" font-family="${FONT}" font-size="24" font-weight="700"
        fill="#ffffff" text-anchor="middle" dominant-baseline="central">T</text>
  <text x="140" y="108" font-family="${FONT}" font-size="25" font-weight="600"
        fill="#171717" dominant-baseline="central">TierList Maker</text>

  <!-- Headline -->
  <text x="80" y="228" font-family="${FONT}" font-size="${headingSize}" font-weight="700"
        fill="#171717" letter-spacing="-2.6">${esc(heading)}</text>
  ${lines
		.map(
			(l, i) =>
				`<text x="80" y="${304 + i * 38}" font-family="${FONT}" font-size="27" fill="#4d4d4d">${esc(l)}</text>`
		)
		.join("\n  ")}

  <!-- Trust strip -->
  <g font-family="${FONT}" font-size="21" fill="#4d4d4d">
    ${bullets
			.map(
				(b, i) =>
					`<circle cx="90" cy="${424 + i * 42}" r="5" fill="#0070f3"/>` +
					`<text x="108" y="${424 + i * 42}" dominant-baseline="central">${esc(b)}</text>`
			)
			.join("\n    ")}
  </g>

  <!-- Mini board. The square-cornered tier label blocks are clipped to the
       board's rounded rect, so they don't poke out at the top/bottom left. -->
  <defs>
    <clipPath id="board-clip">
      <rect x="${BOARD_X}" y="${BOARD_Y}" width="${BOARD_W}" height="${boardH}" rx="16"/>
    </clipPath>
  </defs>
  <g>
    <rect x="${BOARD_X}" y="${BOARD_Y}" width="${BOARD_W}" height="${boardH}" rx="16" fill="#ffffff"/>
    <g clip-path="url(#board-clip)">${rows.map(renderRow).join("")}</g>
    <rect x="${BOARD_X}" y="${BOARD_Y}" width="${BOARD_W}" height="${boardH}" rx="16"
          fill="none" stroke="#e4e4e4" stroke-width="1.5"/>
  </g>

  <text x="80" y="580" font-family="${FONT}" font-size="20" fill="#888888">thetierlistmaker.com</text>
</svg>`;
}

const CARDS = [
	{
		file: "og.png",
		heading: "Tier List Maker",
		lines: ["Drag images or text into", "S–D tiers. Export a clean PNG."],
		bullets: ["Free — no sign-up", "No watermark on exports", "Runs 100% in your browser"],
		rows: [4, 3, 5, 2],
	},
	{
		file: "og-text.png",
		heading: "Text Tier List Maker",
		headingSize: 58,
		lines: ["Rank anything you can type.", "No images needed."],
		bullets: ["Paste a whole list at once", "No watermark on exports", "Runs 100% in your browser"],
		rows: [["Pizza", "Sushi", "Tacos"], ["Ramen", "Burgers"], ["Salad", "Wraps"], ["Kale"]],
	},
	{
		file: "og-anime.png",
		heading: "Anime Tier List Maker",
		headingSize: 47,
		lines: ["Rank 400+ anime with", "cover art already built in."],
		bullets: ["Search a title, drag to rank", "No watermark on exports", "Runs 100% in your browser"],
		rows: [
			["Steins;Gate", "Death Note"],
			["Attack on Titan", "Vinland Saga"],
			["Naruto", "Bleach", "Cowboy Bebop"],
			["Sword Art Online"],
		],
	},
	{
		file: "og-pokemon.png",
		heading: "Pokémon Tier List Maker",
		headingSize: 47,
		lines: ["All 1,025 Pokémon with", "official artwork built in."],
		bullets: ["Gen 1 through Gen 9", "No watermark on exports", "Runs 100% in your browser"],
		rows: [
			["Mewtwo", "Arceus"],
			["Charizard", "Garchomp"],
			["Pikachu", "Snorlax", "Gengar"],
			["Magikarp"],
		],
	},
];

const out = new URL("../public/", import.meta.url);
await mkdir(out, { recursive: true });
for (const c of CARDS) {
	await sharp(Buffer.from(card(c)))
		.png({ compressionLevel: 9 })
		.toFile(fileURLToPath(new URL(c.file, out)));
	console.log("wrote public/" + c.file);
}
