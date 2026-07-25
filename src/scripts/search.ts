/* search.ts — "add an item by searching" for the tier list tool.
 *
 * Two pluggable providers, chosen per page:
 *   web     → live Wikipedia/Wikimedia lookup. CORS-open (origin=*), no key, no
 *             proxy — runs entirely in the browser. Any topic (Messi, Ronaldo…).
 *   catalog → a static JSON catalog shipped with a topic page (Pokémon, anime),
 *             filtered locally for instant results, with a Wikipedia fallback for
 *             anything not in the curated set.
 *
 * This module is LAZY-LOADED by tierlist.ts on first search interaction, so it
 * adds zero weight to initial page load (LCP stays untouched). tierlist.ts owns
 * the <form> submit and calls run(query); this module owns fetching, rendering
 * results into the reserved container, and click-to-add.
 */

export interface SearchResult {
	id: string; // stable-ish id (page id / catalog index) — for keys, not dedupe
	name: string;
	image: string; // thumbnail URL (remote for web, /img/… for catalog)
}

interface SearchOutcome {
	results: SearchResult[];
	// Set when nothing matched literally and these are typo-tolerant guesses, so
	// the panel can say "did you mean" instead of claiming they're real matches.
	fuzzy?: boolean;
}

interface Provider {
	search(query: string, signal?: AbortSignal): Promise<SearchOutcome>;
}

export interface MountOpts {
	input: HTMLInputElement; // the search field — owns focus return + clear-to-close
	results: HTMLElement; // the [data-search-results] container (already in the DOM)
	mode: "web" | "catalog";
	catalogUrl: string | null;
	onPick: (r: SearchResult) => void;
}

const MAX_RESULTS = 18;

// ── Wikipedia provider ─────────────────────────────────────────
// generator=search finds matching articles; prop=pageimages attaches each
// article's lead image. We keep only results that actually have a thumbnail and
// preserve the search ranking (pages arrive keyed by id, so sort by `index`).
//
// pilicense=any is load-bearing. The API defaults to `free`, which returns only
// freely-licensed images — and on Wikipedia essentially every fictional
// character, poster and box art is non-free fair-use. Under the default,
// searching "pikachu" returned 4 thumbnails out of 20 and the Pikachu article
// itself had none, so it was filtered out entirely and the tool looked broken.
// With `any` that same search returns 17 of 20, the article's own artwork
// included.
//
// Never hand-build thumbnail URLs to go with this: upload.wikimedia.org rejects
// arbitrary sizes ("Use thumbnail sizes listed on…", HTTP 400). We always use
// the `source` URL the API hands back, which is a size it has already blessed —
// it snaps our request up to a permitted width, or returns the original file
// when it's smaller than we asked for. Those URLs serve
// `access-control-allow-origin: *`, so html-to-image can still inline them into
// the PNG export, cache-bust query string and all.
const WIKI_THUMB_PX = "320"; // ~2x the 76px tile, and holds up in the 1600px export

// Wikipedia's ranking interleaves entity articles with index/meta pages ("List
// of Dragon Ball characters", "Batman in film"). Those carry thumbnails under
// pilicense=any, so they'd crowd out the actual subject — and a tier list wants
// the thing itself, not an article about a set of things. Keep them (someone may
// genuinely want that logo) but rank them below real entities.
const META_PAGE =
	/^(list|lists|index|outline|glossary|timeline|comparison) of |^history of | in (film|television|popular culture)$| \(disambiguation\)$/i;

const wikiProvider: Provider = {
	async search(query, signal) {
		const url =
			"https://en.wikipedia.org/w/api.php?" +
			new URLSearchParams({
				action: "query",
				format: "json",
				origin: "*",
				generator: "search",
				gsrsearch: query,
				gsrnamespace: "0",
				gsrlimit: "30",
				prop: "pageimages",
				piprop: "thumbnail",
				pithumbsize: WIKI_THUMB_PX,
				pilicense: "any",
			}).toString();
		const res = await fetch(url, { signal });
		if (!res.ok) throw new Error("wiki " + res.status);
		const data = await res.json();
		const pages = data?.query?.pages;
		if (!pages) return { results: [] };
		const results = (Object.values(pages) as any[])
			.filter((p) => p.thumbnail?.source)
			.sort(
				(a, b) =>
					Number(META_PAGE.test(a.title)) - Number(META_PAGE.test(b.title)) ||
					(a.index ?? 0) - (b.index ?? 0)
			)
			.slice(0, MAX_RESULTS)
			.map((p) => ({
				id: "wiki-" + p.pageid,
				name: String(p.title),
				image: String(p.thumbnail.source),
			}));
		return { results };
	},
};

// ── Catalog provider (local JSON filter, ranked) ───────────────
interface CatalogEntry {
	name: string;
	image: string;
	_norm?: string; // cached punctuation-flattened form, for matching
	_words?: string[]; // cached _norm.split(" "), for the per-word typo pass
}
// Flatten to lowercase alphanumerics + single spaces so typing without
// punctuation still matches ("one punch" → "One-Punch Man", "re zero" → "Re:Zero").
//
// Accents are folded to their base letter FIRST. Without that step the stripping
// below turns them into spaces, and "Flabébé" — typed exactly right — becomes
// "flab b", which matches the catalog's "Flabebe" nowhere and isn't close enough
// for the typo pass to rescue either. NFD splits "é" into "e" + a combining
// accent; the second replace drops the accent and leaves the "e".
const normalize = (t: string) =>
	t
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();

// ── Typo tolerance ────────────────────────────────────────────
// Edit distance that counts a swapped pair of neighbours as ONE mistake
// (Damerau/OSA), because that's what it is: "arcues" for "Arceus" is one slip of
// the fingers, and plain Levenshtein charging it as two substitutions pushed it
// outside the slack a six-letter query gets, so Arceus came back as no match.
//
// It also gives up as soon as the answer can't come back under `cutoff`: every
// value in the row being filled is already over it, and the row minimum never
// decreases as we go down. Returns cutoff + 1 to mean "further than you care
// about". Most candidates bail on the first or second row, which is what keeps a
// sweep of the whole catalog under a millisecond.
function distanceWithin(a: string, b: string, cutoff: number): number {
	if (a === b) return 0;
	// Length alone can rule a candidate out before touching any characters.
	// (Still valid with swaps — transposing doesn't change length.)
	if (Math.abs(a.length - b.length) > cutoff) return cutoff + 1;
	// Three rows, because a swap looks two rows and two columns back.
	let prev2 = new Array<number>(b.length + 1);
	let prev = new Array<number>(b.length + 1);
	let curr = new Array<number>(b.length + 1);
	for (let j = 0; j <= b.length; j++) prev[j] = j;
	for (let i = 1; i <= a.length; i++) {
		curr[0] = i;
		let rowMin = i;
		const ca = a.charCodeAt(i - 1);
		const caBefore = i > 1 ? a.charCodeAt(i - 2) : -1;
		for (let j = 1; j <= b.length; j++) {
			const cb = b.charCodeAt(j - 1);
			const cost = ca === cb ? 0 : 1;
			let best = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
			// This pair is the previous pair, swapped.
			if (i > 1 && j > 1 && ca === b.charCodeAt(j - 2) && caBefore === cb) {
				const swapped = prev2[j - 2] + 1;
				if (swapped < best) best = swapped;
			}
			curr[j] = best;
			if (best < rowMin) rowMin = best;
		}
		if (rowMin > cutoff) return cutoff + 1;
		// Rotate: curr becomes prev, prev becomes prev2, and the old prev2 buffer
		// gets reused for the next row.
		const spare = prev2;
		prev2 = prev;
		prev = curr;
		curr = spare;
	}
	return prev[b.length];
}

// How wrong a query is allowed to be, by length. Short queries get no slack at
// all: at three characters, two edits reaches a good fraction of 1,025 names,
// so "chr" would answer with noise instead of admitting it doesn't know.
function slackFor(len: number): number {
	if (len < 4) return 0;
	if (len <= 6) return 1;
	if (len <= 10) return 2;
	return 3;
}

function nearMatches(list: CatalogEntry[], q: string): CatalogEntry[] {
	const slack = slackFor(q.length);
	if (!slack) return [];
	const qWordCount = q.split(" ").length;
	const scored: { entry: CatalogEntry; d: number; i: number }[] = [];
	for (let i = 0; i < list.length; i++) {
		const e = list[i];
		const n = e._norm ?? (e._norm = normalize(e.name));
		let d = distanceWithin(q, n, slack);
		// Compared whole, a short query can't reach a long name — "demon slayr" is
		// 18 characters away from "demon slayer kimetsu no yaiba" and gets ruled
		// out on length before a single letter is read. So also try every run of
		// words the same length as the query: "demon slayer" is one edit away, and
		// for a one-word query this is just "is it near any single word", which is
		// what lets "titen" find "attack on titan".
		if (d > slack) {
			const words = e._words ?? (e._words = n.split(" "));
			for (let s = 0; s + qWordCount <= words.length && d > 0; s++) {
				// Skip the run that is the whole name — already measured above.
				if (qWordCount === words.length) break;
				const dw = distanceWithin(q, words.slice(s, s + qWordCount).join(" "), slack);
				if (dw < d) d = dw;
			}
		}
		if (d <= slack) scored.push({ entry: e, d, i });
	}
	// Closest first. Ties keep catalog order — Pokédex number, not alphabetical,
	// so "charizrd" can't put Charjabug above Charizard.
	scored.sort((a, b) => a.d - b.d || a.i - b.i);
	return scored.slice(0, MAX_RESULTS).map((s) => s.entry);
}
const toResults = (entries: CatalogEntry[]): SearchResult[] =>
	entries.slice(0, MAX_RESULTS).map((e, i) => ({
		id: "cat-" + i + "-" + e.name,
		name: e.name,
		image: e.image,
	}));

function catalogProvider(url: string): Provider {
	let cache: CatalogEntry[] | null = null;
	let loading: Promise<CatalogEntry[]> | null = null;
	function load(): Promise<CatalogEntry[]> {
		if (cache) return Promise.resolve(cache);
		if (!loading) {
			loading = fetch(url)
				.then((r) => {
					if (!r.ok) throw new Error("catalog " + r.status);
					return r.json();
				})
				.then((d: CatalogEntry[]) => (cache = d));
		}
		return loading;
	}
	return {
		async search(query) {
			const list = await load();
			const q = normalize(query);
			if (!q) return { results: [] };
			// Prefix matches rank above substring matches ("char" → Charizard first).
			const starts: CatalogEntry[] = [];
			const includes: CatalogEntry[] = [];
			for (const e of list) {
				const n = e._norm ?? (e._norm = normalize(e.name));
				if (n.startsWith(q)) starts.push(e);
				else if (n.includes(q)) includes.push(e);
			}
			if (starts.length || includes.length) {
				return { results: toResults([...starts, ...includes]) };
			}
			// Nothing matched literally. Rather than send someone to the web for a
			// name we do have, try again allowing for typos — "charizrd", "gyrados"
			// and friends are where most misses come from. Only a search that
			// already found nothing reaches this, so working queries pay nothing.
			const near = nearMatches(list, q);
			return { results: toResults(near), fuzzy: near.length > 0 };
		},
	};
}

export function mountSearch(opts: MountOpts): { run: (query: string) => void; close: () => void } {
	const { input, results, mode, catalogUrl, onPick } = opts;
	const form = input.closest("form");
	const primary: Provider =
		mode === "catalog" && catalogUrl ? catalogProvider(catalogUrl) : wikiProvider;
	// Topic pages fall back to Wikipedia for anything outside the curated catalog.
	const fallback: Provider | null = mode === "catalog" ? wikiProvider : null;

	let controller: AbortController | null = null;
	let bodyEl: HTMLElement | null = null;
	let labelEl: HTMLElement | null = null;

	const isOpen = () => !results.hidden;

	// Dismiss the panel: abort any in-flight request, empty it out (so stale
	// results can't flash back on the next open) and hand focus back to the input
	// when the user closed it deliberately.
	function close(refocus = false) {
		controller?.abort();
		controller = null;
		results.hidden = true;
		results.setAttribute("aria-busy", "false");
		results.replaceChildren();
		bodyEl = labelEl = null;
		if (refocus) input.focus();
	}

	// The panel is built once per open and kept across state changes, so the
	// header (query + close button) stays put while the body swaps between
	// skeleton, results and messages — the dismiss affordance is never missing,
	// including mid-load and on errors.
	function shell(busy: boolean): HTMLElement {
		results.hidden = false;
		results.setAttribute("aria-busy", String(busy));
		if (!bodyEl) {
			const head = document.createElement("div");
			head.className = "tlm-search-head";

			labelEl = document.createElement("p");
			labelEl.className = "tlm-search-label";

			const closeBtn = document.createElement("button");
			closeBtn.type = "button";
			closeBtn.className = "tlm-search-close";
			closeBtn.setAttribute("aria-label", "Close search results");
			closeBtn.innerHTML =
				'<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M5 5l10 10M15 5L5 15"/></svg>';
			closeBtn.addEventListener("click", () => close(true));

			head.append(labelEl, closeBtn);
			bodyEl = document.createElement("div");
			bodyEl.className = "tlm-search-body";
			results.replaceChildren(head, bodyEl);
		}
		return bodyEl;
	}

	function setLabel(text: string) {
		if (labelEl) labelEl.textContent = text;
	}

	function renderSkeleton(query: string) {
		const body = shell(true);
		setLabel(`Searching “${query}”…`);
		const grid = document.createElement("div");
		grid.className = "tlm-search-grid";
		for (let i = 0; i < 6; i++) {
			const s = document.createElement("div");
			s.className = "tlm-search-skel";
			grid.appendChild(s);
		}
		body.replaceChildren(grid);
	}

	function renderMessage(msg: string, action?: { label: string; run: () => void }) {
		const body = shell(false);
		setLabel("No results");
		const wrap = document.createElement("div");
		wrap.className = "tlm-search-msg";
		const span = document.createElement("span");
		span.textContent = msg;
		wrap.appendChild(span);
		if (action) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "tlm-search-more";
			btn.textContent = action.label;
			btn.addEventListener("click", action.run);
			wrap.appendChild(btn);
		}
		body.replaceChildren(wrap);
	}

	function renderResults(list: SearchResult[], query: string, fuzzy = false) {
		const body = shell(false);
		setLabel(
			fuzzy
				? `Nothing spelled “${query}” — did you mean one of these?`
				: `${list.length} result${list.length === 1 ? "" : "s"} for “${query}” — click to add`
		);
		const grid = document.createElement("div");
		grid.className = "tlm-search-grid";
		for (const r of list) {
			const btn = document.createElement("button");
			btn.type = "button";
			btn.className = "tlm-search-item";
			btn.title = r.name;
			btn.setAttribute("aria-label", `Add ${r.name}`);

			const img = document.createElement("img");
			img.src = r.image;
			img.alt = "";
			img.loading = "lazy";
			img.decoding = "async";
			img.width = 64;
			img.height = 64;

			const name = document.createElement("span");
			name.className = "tlm-search-name";
			name.textContent = r.name;

			btn.append(img, name);
			// Add on click; keep the panel open so several picks are quick. The tile
			// shows an "added" tick but stays clickable (add duplicates if you like).
			btn.addEventListener("click", () => {
				onPick(r);
				btn.classList.add("added");
			});
			grid.appendChild(btn);
		}
		// A "did you mean" is a guess, so the web lookup has to stay reachable —
		// what they asked for may genuinely not be in the catalog. "charizard x" is
		// two edits from Charizard, so offering only Charizard would bury the one
		// route that finds the Mega form.
		if (fuzzy && fallback) {
			const wrap = document.createElement("div");
			wrap.className = "tlm-search-msg";
			const more = document.createElement("button");
			more.type = "button";
			more.className = "tlm-search-more";
			more.textContent = `Search the web for “${query}”`;
			more.addEventListener("click", () => runFallback(query));
			wrap.appendChild(more);
			body.replaceChildren(grid, wrap);
		} else {
			body.replaceChildren(grid);
		}
	}

	function runFallback(q: string) {
		if (!fallback) return;
		renderSkeleton(q);
		controller?.abort();
		controller = new AbortController();
		fallback
			.search(q, controller.signal)
			.then(({ results: web }) => {
				if (controller?.signal.aborted) return;
				web.length ? renderResults(web, q) : renderMessage(`No results for “${q}”.`);
			})
			.catch((err) => {
				if (err?.name === "AbortError") return;
				renderMessage("Search failed. Please try again.");
			});
	}

	async function run(query: string) {
		const q = query.trim();
		if (!q) return;
		controller?.abort();
		controller = new AbortController();
		const signal = controller.signal;
		renderSkeleton(q);
		try {
			const { results: list, fuzzy } = await primary.search(q, signal);
			if (signal.aborted) return;
			if (list.length) {
				renderResults(list, q, fuzzy);
			} else if (fallback) {
				// Don't auto-hit the network — respect "catalog first" and offer the
				// web search as an explicit choice.
				renderMessage("No matches in this list.", {
					label: `Search the web for “${q}”`,
					run: () => runFallback(q),
				});
			} else {
				renderMessage(`No results for “${q}”.`);
			}
		} catch (err: any) {
			if (err?.name === "AbortError") return;
			renderMessage("Search failed. Please try again.");
		}
	}

	// ── Dismissal ──────────────────────────────────────────────────
	// Escape closes. Bound on `document`, which fires before the engine's own
	// window-level Escape (bubbling goes document → window), so stopping
	// propagation here keeps a panel dismissal from also clearing the board
	// selection when focus sits on a result tile.
	document.addEventListener("keydown", (e) => {
		if (e.key !== "Escape" || !isOpen()) return;
		e.stopPropagation();
		close(true);
	});

	// Clicking anywhere outside the form or the panel closes it — the panel sits
	// above the item pool, so this is the gesture most people reach for first.
	document.addEventListener("pointerdown", (e) => {
		if (!isOpen()) return;
		const t = e.target as Node;
		if (results.contains(t) || form?.contains(t)) return;
		close();
	});

	// Emptying the field (including via the native ✕ on type="search") clears the
	// panel too, so the box and what's below it never disagree.
	input.addEventListener("input", () => {
		if (!input.value.trim() && isOpen()) close();
	});

	return { run, close };
}
