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

interface Provider {
	search(query: string, signal?: AbortSignal): Promise<SearchResult[]>;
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
		if (!pages) return [];
		return (Object.values(pages) as any[])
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
	},
};

// ── Catalog provider (local JSON filter, ranked) ───────────────
interface CatalogEntry {
	name: string;
	image: string;
	_norm?: string; // cached punctuation-flattened form, for matching
}
// Flatten to lowercase alphanumerics + single spaces so typing without
// punctuation still matches ("one punch" → "One-Punch Man", "re zero" → "Re:Zero").
const normalize = (t: string) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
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
			if (!q) return [];
			// Prefix matches rank above substring matches ("char" → Charizard first).
			const starts: CatalogEntry[] = [];
			const includes: CatalogEntry[] = [];
			for (const e of list) {
				const n = e._norm ?? (e._norm = normalize(e.name));
				if (n.startsWith(q)) starts.push(e);
				else if (n.includes(q)) includes.push(e);
			}
			return [...starts, ...includes].slice(0, MAX_RESULTS).map((e, i) => ({
				id: "cat-" + i + "-" + e.name,
				name: e.name,
				image: e.image,
			}));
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

	function renderResults(list: SearchResult[], query: string) {
		const body = shell(false);
		setLabel(`${list.length} result${list.length === 1 ? "" : "s"} for “${query}” — click to add`);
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
		body.replaceChildren(grid);
	}

	function runFallback(q: string) {
		if (!fallback) return;
		renderSkeleton(q);
		controller?.abort();
		controller = new AbortController();
		fallback
			.search(q, controller.signal)
			.then((web) => {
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
			const list = await primary.search(q, signal);
			if (signal.aborted) return;
			if (list.length) {
				renderResults(list, q);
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
