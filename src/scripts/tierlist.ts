/* TierList Maker — client engine
 * Pointer-based drag & drop (mouse + touch), tier editing, selection,
 * localStorage autosave, undo/redo, and watermark-free PNG export.
 *
 * The default board is server-rendered (see TierListMaker.astro). On first
 * load — when there's no saved state — this engine ADOPTS that existing DOM
 * instead of rebuilding it, so the tool is stable and interactive from the
 * first paint with no layout shift. Defaults/types live in tierlist-defaults.ts
 * and are shared with the component so the two can never drift.
 */

import {
	type Item,
	type Tier,
	type Placement,
	type State,
	DEFAULT_TIERS,
	buildDefaultState,
	pickTextColor,
} from "./tierlist-defaults";
import { getImages, putImage, deleteImages, allKeys, prepareImage } from "./image-store";

const SWATCHES = [
	"#ff7a7a", "#ffb066", "#ffde68", "#9be17f", "#6cc4f5", "#b98be6",
	"#ff4d4d", "#f5a623", "#f9cb28", "#00dfd8", "#007cf0", "#7928ca",
	"#ff0080", "#50e3c2", "#171717", "#8f8f8f", "#c7c7c7", "#ffffff",
];

// Tier label cap. Must match the maxlength on the tier-settings input in
// TierListMaker.astro — the label is editable from both places.
const MAX_TIER_LABEL = 24;

// Number of color buckets a text item can land in. Must match the [data-tone]
// hue rules in TierListMaker.astro.
const TONE_COUNT = 8;

/** Pick a color bucket for a text item from the text itself.
 *
 * Deliberately derived rather than stored: a hash means the same word always
 * gets the same color — across a reload, across the four boards, and across
 * devices — without adding a field to `state` that every existing saved board
 * would be missing. Random assignment would have needed all three of a state
 * field, a migration, and a re-roll on every undo snapshot. */
function toneFor(text: string): number {
	let h = 0;
	for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
	return Math.abs(h) % TONE_COUNT;
}

const uid = () => Math.random().toString(36).slice(2, 9);

// ── Root elements ──────────────────────────────────────────────
const root = document.querySelector<HTMLElement>(".tlm");
if (root) init(root);

function init(root: HTMLElement) {
	const tiersEl = root.querySelector<HTMLElement>("#tlm-tiers")!;
	const poolEl = root.querySelector<HTMLElement>("#tlm-pool")!;
	const boardEl = root.querySelector<HTMLElement>("#tlm-board")!;
	const titleEl = root.querySelector<HTMLInputElement>("#tlm-title")!;
	const fileInput = root.querySelector<HTMLInputElement>("#tlm-file")!;
	const poolCount = root.querySelector<HTMLElement>("#tlm-pool-count")!;
	const clearBtn = root.querySelector<HTMLButtonElement>('[data-action="clear-items"]');
	const resetBtn = root.querySelector<HTMLButtonElement>('[data-action="reset"]');
	const tierTpl = document.querySelector<HTMLTemplateElement>("#tlm-tier-tpl")!;

	// Text-only mode (set on the root by the component) hides all image chrome and
	// seeds the pool with text examples. Each tool persists under its own key so
	// the image and text boards never overwrite one another.
	const textOnly = root.dataset.mode === "text";
	const STORAGE_KEY = root.dataset.storageKey || "tlm-state-v1";

	const saved = load();
	// No saved state → the server-rendered default board is already on the page;
	// adopt it (skip the initial render) to avoid any first-paint flash/shift.
	const adoptSSR = saved === null;
	let state: State = saved ?? buildDefaultState();
	const undoStack: string[] = [];
	const redoStack: string[] = [];
	const selection = new Set<string>();

	// ── Uploaded image bytes ──────────────────────────────────
	// Kept OUT of `state` on purpose. `state` is what gets JSON-serialised into
	// localStorage on every change and into every undo snapshot, so anything held
	// here would be duplicated up to 60 times in memory and would blow the
	// localStorage budget within a few photos. Instead `state` records only that an
	// item HAS an image (`stored: true`); the bytes live in IndexedDB and are
	// mirrored here for the session so re-renders stay synchronous.
	const imgCache = new Map<string, string>();
	// IndexedDB keys are namespaced per tool, so the four boards never collide.
	const imgKey = (itemId: string) => `${STORAGE_KEY}:${itemId}`;
	/** The URL to put in an <img> for this item, if we have one yet. */
	const srcFor = (item: Item): string | undefined =>
		item.src ?? (item.stored ? imgCache.get(item.id) : undefined);

	// ── Image crop / shape mode (a view preference, kept out of undo history
	//    and stored under its own key so undo/redo never touches it) ──
	const CROP_KEY = "tlm-crop-v1";
	const CROP_MODES = ["square", "landscape", "portrait", "round", "original"];
	const cropSelect = root.querySelector<HTMLSelectElement>("[data-crop-select]");
	let cropMode = "square";
	try {
		const v = localStorage.getItem(CROP_KEY);
		if (v && CROP_MODES.includes(v)) cropMode = v;
	} catch {
		/* ignore */
	}
	root.dataset.crop = cropMode;
	if (cropSelect) {
		cropSelect.value = cropMode;
		cropSelect.addEventListener("change", () => {
			cropMode = CROP_MODES.includes(cropSelect.value) ? cropSelect.value : "square";
			root.dataset.crop = cropMode;
			try {
				localStorage.setItem(CROP_KEY, cropMode);
			} catch {
				/* ignore */
			}
		});
	}

	// ── Persistence ───────────────────────────────────────────
	function load(): State | null {
		try {
			const raw = localStorage.getItem(STORAGE_KEY);
			if (!raw) return null;
			const s = JSON.parse(raw) as State;
			if (!s.tiers || !s.items || !s.placement) return null;
			return s;
		} catch {
			return null;
		}
	}
	function persist() {
		try {
			// Image bytes are not in here (see imgCache) — this is just the board
			// structure, a couple of KB even for a very large list.
			localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
			clearStorageWarning();
		} catch {
			// Should now be nearly unreachable, but if the board itself can't be
			// written the user needs to hear it rather than lose work believing the
			// "everything is saved in your browser" line under the board.
			warnStorage("Your board couldn't be saved in this browser — export your list to keep it.");
		}
	}
	function snapshot() {
		// Cheap now that image bytes live outside `state`: a snapshot of a 200-item
		// board is a few KB, where it used to be the sum of every photo on it.
		undoStack.push(JSON.stringify(state));
		if (undoStack.length > 60) undoStack.shift();
		redoStack.length = 0;
		updateUndoRedo();
	}

	// ── Storage warnings ──────────────────────────────────────
	// The board used to claim "everything is saved in your browser" while quietly
	// dropping writes. If a save can't happen, say so.
	const storageWarnEl = root.querySelector<HTMLElement>("[data-storage-warning]");
	let boardSaveFailed = false;
	function warnStorage(msg: string, fromBoardSave = false) {
		if (fromBoardSave) boardSaveFailed = true;
		if (!storageWarnEl) return;
		storageWarnEl.textContent = msg;
		storageWarnEl.hidden = false;
	}
	function clearStorageWarning() {
		// Only retract the "board couldn't be saved" notice, and only once a save
		// really succeeds. An image-storage warning stands until reload — those
		// bytes genuinely aren't coming back.
		if (!boardSaveFailed || !storageWarnEl) return;
		boardSaveFailed = false;
		storageWarnEl.hidden = true;
	}

	// ── Upload progress ───────────────────────────────────────
	// Shrinking a folder of photos takes seconds. Without this the toolbar just
	// sits there and the tool looks hung, so the button doubles as the progress
	// readout — the same pattern Export PNG already uses.
	const addImageBtn = root.querySelector<HTMLButtonElement>('[data-action="add-image"]');
	let addImageLabel = "";
	function setUploadProgress(done: number, total: number) {
		if (!addImageBtn) return;
		if (!total) {
			addImageBtn.disabled = false;
			if (addImageLabel) addImageBtn.innerHTML = addImageLabel;
			return;
		}
		if (!addImageLabel) addImageLabel = addImageBtn.innerHTML;
		addImageBtn.disabled = true;
		addImageBtn.textContent = total > 1 ? `Adding ${done}/${total}…` : "Adding…";
	}

	// ── Image hydration (IndexedDB → tiles) ───────────────────
	/** Fill in tiles whose bytes we now have; show the dead-image fallback for any
	 *  whose bytes have gone missing (storage cleared or evicted by the browser). */
	function applyLoadedImages(items: Item[]) {
		for (const item of items) {
			const src = srcFor(item);
			const tiles = root.querySelectorAll<HTMLElement>(`[data-item-id="${item.id}"]`);
			if (!src) {
				tiles.forEach((el) => {
					el.querySelector("img")?.remove();
					if (el.querySelector(".tlm-item-text")) return;
					const alt = document.createElement("span");
					alt.className = "tlm-item-text";
					alt.textContent = item.text || "Image unavailable";
					el.insertBefore(alt, el.firstChild);
				});
				continue;
			}
			tiles.forEach((el) => {
				const im = el.querySelector("img");
				if (im && !im.getAttribute("src")) im.src = src;
			});
			ensureImageMeta(item);
		}
	}

	async function hydrateImages() {
		// 1. Migrate boards saved by an older build, which kept upload bytes inline
		//    as data URLs inside the state. Moving them out is what frees the
		//    localStorage budget for everyone who already has a board.
		const legacy = Object.values(state.items).filter(
			(i) => i.kind === "image" && i.src?.startsWith("data:")
		);
		if (legacy.length) {
			let moved = 0;
			for (const item of legacy) {
				imgCache.set(item.id, item.src!);
				// If the write fails, leave the item inline and untouched — an
				// oversized board still beats a board with holes in it.
				if (!(await putImage(imgKey(item.id), item.src!))) continue;
				delete item.src;
				item.stored = true;
				moved++;
			}
			if (moved) persist();
		}

		// 2. Pull in bytes for items stored on a previous visit.
		const wanted = Object.values(state.items).filter((i) => i.stored && !imgCache.has(i.id));
		if (wanted.length) {
			const found = await getImages(wanted.map((i) => imgKey(i.id)));
			for (const item of wanted) {
				const data = found.get(imgKey(item.id));
				if (data) imgCache.set(item.id, data);
			}
			applyLoadedImages(wanted);
		}

		// 3. Drop bytes nothing references. Safe HERE and only here: undo history is
		//    empty at startup, so an unreferenced image is genuinely unreachable.
		//    Mid-session we deliberately keep everything, because undoing a delete
		//    has to be able to bring the picture back.
		const keys = await allKeys();
		const mine = keys.filter((k) => k.startsWith(`${STORAGE_KEY}:`));
		if (!mine.length) return;
		const live = new Set(Object.keys(state.items).map(imgKey));
		const orphans = mine.filter((k) => !live.has(k));
		if (orphans.length) deleteImages(orphans);
	}
	function updateUndoRedo() {
		root.querySelector<HTMLButtonElement>('[data-action="undo"]')!.disabled = undoStack.length === 0;
		root.querySelector<HTMLButtonElement>('[data-action="redo"]')!.disabled = redoStack.length === 0;
	}

	// ── Rendering ─────────────────────────────────────────────
	function itemNode(item: Item): HTMLElement {
		const el = document.createElement("div");
		el.className = "tlm-item";
		el.dataset.itemId = item.id;
		el.tabIndex = 0;
		el.setAttribute("role", "button");
		if (item.kind === "image") {
			const img = document.createElement("img");
			// An upload's bytes may still be in flight from IndexedDB. Leave `src`
			// unset until they land (see hydrateImages) rather than assigning ""
			// — an empty src would fire the error path below on a perfectly good
			// image. The tile is already correctly sized either way, so filling in
			// late costs no layout shift.
			const src = srcFor(item);
			if (src) img.src = src;
			// Search-added items carry the result's name; uploads have none and stay
			// decorative (empty alt) rather than getting a meaningless filename.
			img.alt = item.text ?? "";
			img.width = 80;
			img.height = 80;
			img.draggable = false;
			// A saved board holds remote URLs (search results), which can rot. Rather
			// than leave a blank tile, fall back to the name as a text chip — the
			// board still reads correctly and the item stays draggable.
			img.onerror = () => {
				img.remove();
				const alt = document.createElement("span");
				alt.className = "tlm-item-text";
				alt.textContent = item.text || "Image unavailable";
				el.insertBefore(alt, el.firstChild);
			};
			// Smart crop: focus object-position on the detected subject so
			// square/round/landscape crops frame the content, not the center.
			if (item.focal) img.style.objectPosition = `${item.focal.x}% ${item.focal.y}%`;
			// Aspect drives the "No crop" tile width (definite, avoids clipping).
			if (item.aspect) el.style.setProperty("--tlm-aspect", String(item.aspect));
			// Cheap no-op when already measured at the current version; re-measures
			// anything older (see ensureImageMeta).
			ensureImageMeta(item);
			el.appendChild(img);
			el.setAttribute("aria-label", item.text ? `Image item: ${item.text}` : "Image item");
		} else {
			const span = document.createElement("span");
			span.className = "tlm-item-text";
			span.textContent = item.text ?? "";
			el.appendChild(span);
			// Colors the chip (see the [data-tone] rules in TierListMaker.astro).
			// Set only on real text items — the fallback caption an image tile grows
			// when its picture is missing stays neutral, so a dead image still reads
			// as a dead image rather than as a text item.
			el.dataset.tone = String(toneFor(item.text ?? ""));
			el.setAttribute("aria-label", `Text item: ${item.text ?? ""}`);
		}
		const rm = document.createElement("button");
		rm.type = "button";
		rm.className = "tlm-remove no-export";
		rm.setAttribute("aria-label", "Remove item");
		rm.textContent = "×";
		el.appendChild(rm);
		if (selection.has(item.id)) el.classList.add("selected");
		return el;
	}

	// ── Smart crop: detect focal point + aspect ratio from image content ──
	// Bumped when the measurement itself changes, so boards saved by an older
	// build get re-measured instead of keeping stale values. v2: added the CORS
	// opt-in below — before it, every remote (search-added) image silently failed
	// the pixel read and was stored with a dead-center fallback.
	const META_VERSION = 2;
	const focalPending = new Set<string>();
	function ensureImageMeta(item: Item) {
		const measured = item.focal && item.aspect && item.metaV === META_VERSION;
		const src = srcFor(item);
		// No src yet means an upload still loading from IndexedDB; hydrateImages
		// calls back here once the bytes arrive.
		if (!src || measured || focalPending.has(item.id)) return;
		focalPending.add(item.id);
		computeImageMeta(src).then((meta) => {
			focalPending.delete(item.id);
			const it = state.items[item.id];
			if (!it) return;
			it.focal = meta.focal;
			it.aspect = meta.aspect;
			root.querySelectorAll<HTMLElement>(`[data-item-id="${item.id}"]`).forEach((el) => {
				el.style.setProperty("--tlm-aspect", String(meta.aspect));
				const im = el.querySelector("img");
				if (im) im.style.objectPosition = `${meta.focal.x}% ${meta.focal.y}%`;
			});
			// Only bank a real measurement. A fallback (unreachable image, blocked
			// pixels) stays unversioned so the next visit tries again rather than
			// freezing a center crop in place forever.
			if (meta.ok) {
				it.metaV = META_VERSION;
				persist();
			}
		});
	}

	// Aspect ratio + weighted centroid of "interesting" pixels (saturation +
	// edge energy). Downscales to ≤48px for speed; falls back on any failure.
	// `ok` reports whether the pixels were actually readable, so the caller knows
	// not to persist a guess (see ensureImageMeta).
	function computeImageMeta(
		src: string
	): Promise<{ focal: { x: number; y: number }; aspect: number; ok: boolean }> {
		return new Promise((resolve) => {
			const fallback = { focal: { x: 50, y: 50 }, aspect: 1, ok: false };
			const img = new Image();
			// Load remote images under CORS so the canvas stays untainted and
			// getImageData below is allowed to run. Without this every cross-origin
			// image (everything added via the web search) threw a SecurityError,
			// was swallowed by the catch, and got a center crop. Wikimedia serves
			// `access-control-allow-origin: *`, so this is a straight upgrade; a host
			// that refuses CORS simply fails to load and takes the fallback, which is
			// exactly where it ended up before.
			img.crossOrigin = "anonymous";
			img.onerror = () => resolve(fallback);
			img.onload = () => {
				try {
					const W = img.naturalWidth,
						H = img.naturalHeight;
					if (!W || !H) return resolve(fallback);
					const aspect = W / H;
					const scale = Math.min(1, 48 / Math.max(W, H));
					const w = Math.max(1, Math.round(W * scale));
					const h = Math.max(1, Math.round(H * scale));
					const c = document.createElement("canvas");
					c.width = w;
					c.height = h;
					const ctx = c.getContext("2d", { willReadFrequently: true });
					// No 2D context is an environment failure, not an answer — leave it
					// unbanked so a later visit can measure properly.
					if (!ctx) return resolve({ focal: { x: 50, y: 50 }, aspect, ok: false });
					ctx.drawImage(img, 0, 0, w, h);
					const d = ctx.getImageData(0, 0, w, h).data;
					const lum = (i: number) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
					let sx = 0,
						sy = 0,
						sw = 0;
					for (let y = 0; y < h; y++) {
						for (let x = 0; x < w; x++) {
							const i = (y * w + x) * 4;
							if (d[i + 3] < 16) continue; // transparent → background
							const mx = Math.max(d[i], d[i + 1], d[i + 2]);
							const mn = Math.min(d[i], d[i + 1], d[i + 2]);
							const sat = mx === 0 ? 0 : (mx - mn) / mx;
							let edge = 0;
							if (x + 1 < w) edge += Math.abs(lum(i) - lum(i + 4));
							if (y + 1 < h) edge += Math.abs(lum(i) - lum(i + w * 4));
							const weight = sat * 2 + (edge / 255) * 3;
							sx += x * weight;
							sy += y * weight;
							sw += weight;
						}
					}
					// A uniform image (solid colour, blank) has no salient region — dead
					// centre genuinely IS the right answer here, so bank it.
					if (sw <= 0) return resolve({ focal: { x: 50, y: 50 }, aspect, ok: true });
					resolve({
						focal: {
							x: Math.round(Math.min(100, Math.max(0, (sx / sw / (w - 1 || 1)) * 100))),
							y: Math.round(Math.min(100, Math.max(0, (sy / sw / (h - 1 || 1)) * 100))),
						},
						aspect,
						ok: true,
					});
				} catch {
					resolve(fallback);
				}
			};
			img.src = src;
		});
	}

	function render() {
		titleEl.value = state.title;
		tiersEl.replaceChildren();
		for (const tier of state.tiers) tiersEl.appendChild(renderTier(tier));
		poolEl.replaceChildren();
		for (const id of state.placement.pool ?? []) {
			const item = state.items[id];
			if (item) poolEl.appendChild(itemNode(item));
		}
		updatePoolCount();
		updateUndoRedo();
		// Catch-all for the paths that change selection then re-render (delete,
		// undo/redo, keyboard placement).
		updateTip();
	}

	function renderTier(tier: Tier): HTMLElement {
		const node = tierTpl.content.firstElementChild!.cloneNode(true) as HTMLElement;
		node.dataset.tierId = tier.id;
		const labelWrap = node.querySelector<HTMLElement>("[data-tier-label]")!;
		labelWrap.style.background = tier.color;
		const labelText = node.querySelector<HTMLElement>(".tlm-label-text")!;
		labelText.textContent = tier.label;
		labelText.style.color = pickTextColor(tier.color);
		const zone = node.querySelector<HTMLElement>("[data-tier-zone]")!;
		zone.dataset.dropzone = tier.id;
		for (const id of state.placement[tier.id] ?? []) {
			const item = state.items[id];
			if (item) zone.appendChild(itemNode(item));
		}
		return node;
	}

	function updatePoolCount() {
		const n = (state.placement.pool ?? []).length;
		poolCount.textContent = n ? `${n} item${n === 1 ? "" : "s"}` : "";
		// "Clear all" sits in the pool header and empties only the pool, so it tracks
		// the pool count — NOT the board total. Ranked items are none of its business,
		// and must not keep it alive once the tray itself is empty.
		if (clearBtn) clearBtn.disabled = n === 0;
		updatePoolPlaceholder(n === 0);
		updatePoolAddTile(n === 0);
		// Every path that changes placement funnels through here (render, drag sync,
		// keyboard placement, add, delete) — which is exactly when Reset flips between
		// useful and no-op, so this is the one hook that has to refresh it too.
		updateResetBtn();
	}

	// Reset restores the stock S–D tiers and drops every item back in the pool, so on
	// a board already in that shape it changes nothing — yet it would still open its
	// confirm dialog and push a no-op onto the undo stack, making a later Ctrl+Z look
	// broken. Grey it out instead. Note an EMPTY board can still need it: no items but
	// renamed or recoloured tiers is a real change waiting to happen.
	function updateResetBtn() {
		if (resetBtn) resetBtn.disabled = isDefaultBoard();
	}

	/** True when reset() would hand back the board we already have. Mirrors what
	 *  reset() actually rebuilds: the default tiers, and nothing ranked into them.
	 *  (Title is excluded — reset() deliberately keeps it.) */
	function isDefaultBoard(): boolean {
		for (const tier of state.tiers) {
			if ((state.placement[tier.id] ?? []).length) return false;
		}
		return (
			state.tiers.length === DEFAULT_TIERS.length &&
			state.tiers.every((t, i) => {
				const d = DEFAULT_TIERS[i];
				return t.id === d.id && t.label === d.label && t.color === d.color;
			})
		);
	}

	// Persistent "+" tile shown alongside existing pool items so users can add more
	// without reaching for the toolbar. Hidden when the pool is empty (the larger
	// placeholder already offers that). Always kept as the pool's last child, and
	// excluded from drag (no .tlm-item) and export (.no-export).
	function updatePoolAddTile(empty: boolean) {
		const existing = poolEl.querySelector<HTMLButtonElement>("[data-pool-add]");
		if (empty) {
			existing?.remove();
			return;
		}
		let tile = existing;
		if (!tile) {
			tile = document.createElement("button");
			tile.type = "button";
			tile.dataset.poolAdd = "";
			tile.dataset.action = textOnly ? "add-text" : "add-image";
			tile.className = "tlm-pool-add no-export";
			const label = textOnly ? "Add a text item" : "Add images";
			tile.title = label;
			tile.setAttribute("aria-label", label);
			tile.innerHTML =
				'<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
		}
		// appendChild moves an existing node, so the tile stays last after renders
		// or drag-drop reorders.
		poolEl.appendChild(tile);
	}

	// Empty pool → show an upload dropzone (click opens the file picker via the
	// shared `add-image` action; drag-drop is handled by the file drop listener).
	function updatePoolPlaceholder(empty: boolean) {
		const existing = poolEl.querySelector<HTMLElement>("[data-pool-placeholder]");
		if (empty && !existing) {
			const ph = document.createElement("button");
			ph.type = "button";
			ph.dataset.poolPlaceholder = "";
			ph.dataset.action = textOnly ? "add-text" : "add-image";
			ph.className = "tlm-pool-empty";
			ph.innerHTML = textOnly
				? '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 7V5h12v2M12 5v14M9 19h6"/></svg>' +
					'<span class="text-sm font-medium">Click to add items — type or paste a whole list</span>'
				: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4m0 0 4 4m-4-4-4 4"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>' +
					'<span class="text-sm font-medium">Drop images here or click to upload</span>';
			poolEl.appendChild(ph);
		} else if (!empty && existing) {
			existing.remove();
		}
	}

	// ── Targeted DOM updates ──────────────────────────────────
	// render() rebuilds the whole board, which is right after a structural change
	// (tiers reordered, undo, a fresh load) but wasteful for the common ones. Adding
	// an item used to re-create every tile on the board, so adding fifty search
	// results did fifty full rebuilds — quadratic work, and every image element was
	// destroyed and re-decoded each time. These do the minimum instead.

	/** Add tiles for items appended to the pool. */
	function appendPoolItems(items: Item[]) {
		for (const item of items) poolEl.appendChild(itemNode(item));
		updatePoolCount(); // also re-seats the "+" tile as the last child
		updateUndoRedo();
	}

	/** Drop tiles for items that no longer exist. */
	function removeItemNodes(ids: string[]) {
		for (const id of ids) {
			root.querySelectorAll(`[data-item-id="${id}"]`).forEach((n) => n.remove());
		}
		updatePoolCount();
		updateUndoRedo();
		updateTip();
	}

	/** Relocate existing tiles into a zone, keeping their nodes (and loaded images)
	 *  intact rather than rebuilding them. */
	function moveItemNodes(ids: string[], zoneId: string) {
		const zoneEl = root.querySelector<HTMLElement>(`[data-dropzone="${zoneId}"]`);
		if (!zoneEl) return render(); // zone missing — fall back to a full rebuild
		for (const id of ids) {
			const node = root.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
			if (node) zoneEl.appendChild(node);
		}
		updatePoolCount();
		updateUndoRedo();
	}

	// ── Sync model from DOM (after a drag) ────────────────────
	function syncFromDom() {
		const placement: Placement = { pool: [] };
		for (const tier of state.tiers) placement[tier.id] = [];
		root.querySelectorAll<HTMLElement>("[data-dropzone]").forEach((zone) => {
			const zid = zone.dataset.dropzone!;
			placement[zid] = [...zone.querySelectorAll<HTMLElement>("[data-item-id]")].map(
				(n) => n.dataset.itemId!
			);
		});
		state.placement = placement;
		updatePoolCount();
		persist();
	}

	// ── Item creation ─────────────────────────────────────────
	function addItem(item: Item) {
		state.items[item.id] = item;
		(state.placement.pool ||= []).push(item.id);
	}
	async function addImages(files: FileList | File[]) {
		const imgs = [...files].filter((f) => f.type.startsWith("image/"));
		if (!imgs.length) return;
		snapshot();
		let added = 0;
		let skipped = 0;
		let storeFailed = false;

		// Shrinking is CPU-bound (decode a full-size photo, scale it, re-encode), so
		// a folder-sized drop takes real time. Run a few at once to use more than one
		// core, but only a few: each in-flight file holds a full-resolution bitmap in
		// memory, and thirty of those at once is how you get a tab killed on a phone.
		// Results go into a positional array so items still land in the order picked,
		// regardless of which finishes first.
		const CONCURRENCY = 3;
		const prepared: (string | null)[] = new Array(imgs.length).fill(null);
		let cursor = 0;
		let done = 0;
		setUploadProgress(0, imgs.length);
		await Promise.all(
			Array.from({ length: Math.min(CONCURRENCY, imgs.length) }, async () => {
				while (cursor < imgs.length) {
					const i = cursor++;
					prepared[i] = await prepareImage(imgs[i]);
					setUploadProgress(++done, imgs.length);
				}
			})
		);
		setUploadProgress(0, 0);

		const newItems: Item[] = [];
		for (const dataUrl of prepared) {
			if (!dataUrl) {
				skipped++; // couldn't decode it — keep going, report at the end
				continue;
			}
			const id = uid();
			imgCache.set(id, dataUrl);
			const item: Item = { id, kind: "image", stored: true };
			addItem(item);
			newItems.push(item);
			added++;
			if (!(await putImage(imgKey(id), dataUrl))) storeFailed = true;
		}
		if (!added) {
			// Nothing landed, so the snapshot above describes no change. Drop it
			// rather than leave an undo step that appears to do nothing.
			undoStack.pop();
			updateUndoRedo();
			warnStorage(
				skipped === 1
					? "That file couldn't be read as an image."
					: `Those ${skipped} files couldn't be read as images.`
			);
			return;
		}
		appendPoolItems(newItems);
		persist();
		// The images are on the board and usable either way — but if they couldn't
		// be written they won't survive a reload, and staying quiet about that is
		// exactly the failure this whole change exists to remove.
		if (storeFailed) {
			warnStorage("Images couldn't be saved for next time — export your list to keep it.");
		} else if (skipped) {
			warnStorage(`${skipped} file${skipped === 1 ? "" : "s"} couldn't be read and ${skipped === 1 ? "was" : "were"} skipped.`);
		}
	}
	// Add a single image by URL (from the search box — a remote Wikipedia thumb or
	// a self-hosted catalog image). Mirrors addImages but for one already-hosted
	// URL, so it flows through the same render/persist/undo pipeline. The name
	// rides along for alt text and as the fallback if the URL later dies.
	function addImageUrl(src: string, name?: string) {
		if (!src) return;
		snapshot();
		const item: Item = { id: uid(), kind: "image", src, text: name };
		addItem(item);
		appendPoolItems([item]); // one new tile, not a whole-board rebuild
		persist();
	}
	// Add one or many text items in a single undo step. Each line becomes an item;
	// blanks are dropped and each is capped at 60 chars. Shared by the inline
	// quick-add box and the batch "Add text" modal.
	function addTexts(texts: string[]) {
		const clean = texts.map((t) => t.trim().slice(0, 60)).filter(Boolean);
		if (!clean.length) return;
		snapshot();
		const added: Item[] = clean.map((text) => ({ id: uid(), kind: "text" as const, text }));
		for (const item of added) addItem(item);
		appendPoolItems(added);
		persist();
	}

	// ── Tier operations ───────────────────────────────────────
	function addTier() {
		snapshot();
		const tier: Tier = { id: uid(), label: "New", color: "#c7c7c7" };
		state.tiers.push(tier);
		state.placement[tier.id] = [];
		render();
		persist();
	}
	function deleteTier(id: string) {
		snapshot();
		const items = state.placement[id] ?? [];
		(state.placement.pool ||= []).push(...items);
		state.tiers = state.tiers.filter((t) => t.id !== id);
		delete state.placement[id];
		render();
		persist();
	}
	function moveTier(id: string, dir: -1 | 1) {
		const i = state.tiers.findIndex((t) => t.id === id);
		const j = i + dir;
		if (i < 0 || j < 0 || j >= state.tiers.length) return;
		snapshot();
		[state.tiers[i], state.tiers[j]] = [state.tiers[j], state.tiers[i]];
		render();
		persist();
	}
	function recolorTier(id: string, color: string) {
		const tier = state.tiers.find((t) => t.id === id);
		if (!tier) return;
		snapshot();
		tier.color = color;
		render();
		persist();
	}

	// Place items into a zone by id — the keyboard equivalent of a drag. Items keep
	// their on-board order and are appended to the end of the target, which is where
	// a drag-to-the-end would put them.
	function moveItemsToZone(ids: string[], zoneId: string) {
		if (!ids.length || !(zoneId in state.placement)) return;
		const ordered = orderIds(ids); // read DOM order before we re-render
		const moving = new Set(ordered);
		snapshot();
		for (const zid of Object.keys(state.placement)) {
			state.placement[zid] = state.placement[zid].filter((x) => !moving.has(x));
		}
		state.placement[zoneId].push(...ordered);
		// Relocating the existing nodes keeps focus, selection and already-decoded
		// images intact — a full rebuild would drop all three on every keypress.
		moveItemNodes(ordered, zoneId);
		persist();
		root.querySelector<HTMLElement>(`[data-item-id="${ordered[0]}"]`)?.focus();
	}

	function removeItems(ids: string[]) {
		if (!ids.length) return;
		snapshot();
		const gone = new Set(ids);
		for (const id of ids) {
			delete state.items[id];
			selection.delete(id);
		}
		for (const zid of Object.keys(state.placement)) {
			state.placement[zid] = state.placement[zid].filter((x) => !gone.has(x));
		}
		removeItemNodes(ids); // pull just those tiles, leave the rest alone
		persist();
	}

	async function reset() {
		const ok = await confirmDialog({
			title: "Reset tier list?",
			message: "This restores the S–D tiers and moves every item back to the pool. You can undo this with Ctrl+Z.",
			confirmLabel: "Reset",
		});
		if (!ok) return;
		snapshot();
		// Keep the user's items; restore the default S–D tiers and pool them all.
		const items = state.items;
		const placement: Placement = { pool: Object.values(items).map((i) => i.id) };
		for (const t of DEFAULT_TIERS) placement[t.id] = [];
		state = {
			title: state.title,
			tiers: DEFAULT_TIERS.map((t) => ({ ...t })),
			items,
			placement,
		};
		render();
		persist();
	}

	// The pool's own button, scoped to the pool: it empties the tray and leaves
	// anything already ranked into a tier alone — a control that lives inside a
	// section header should not reach outside it. Wiping the whole board is still
	// two clicks away and reads as what it is: Reset drops every item back into the
	// pool, then this clears them.
	async function clearPool() {
		const ids = [...(state.placement.pool ?? [])];
		if (!ids.length) return;
		const ok = await confirmDialog({
			title: "Clear the item pool?",
			message: `This removes the ${ids.length} unranked item${
				ids.length === 1 ? "" : "s"
			} from the pool. Anything you've already ranked stays where it is. You can undo this with Ctrl+Z.`,
			confirmLabel: "Clear all",
		});
		if (!ok) return;
		// removeItems already does every part of this: snapshot, drop the items and
		// their placement entries, pull just those tiles, persist.
		removeItems(ids);
	}

	// ── Undo / redo ───────────────────────────────────────────
	function undo() {
		const prev = undoStack.pop();
		if (prev === undefined) return;
		redoStack.push(JSON.stringify(state));
		state = JSON.parse(prev);
		selection.clear();
		render();
		persist();
	}
	function redo() {
		const next = redoStack.pop();
		if (next === undefined) return;
		undoStack.push(JSON.stringify(state));
		state = JSON.parse(next);
		selection.clear();
		render();
		persist();
	}

	// ── Confirmation modal ────────────────────────────────────
	const confirmDlg = root.querySelector<HTMLDialogElement>("#tlm-confirm")!;
	const confirmTitle = confirmDlg.querySelector<HTMLElement>("#tlm-confirm-title")!;
	const confirmMsg = confirmDlg.querySelector<HTMLElement>("#tlm-confirm-msg")!;
	const confirmOk = confirmDlg.querySelector<HTMLButtonElement>("[data-confirm-ok]")!;
	const confirmCancel = confirmDlg.querySelector<HTMLButtonElement>("[data-confirm-cancel]")!;

	function confirmDialog(opts: {
		title: string;
		message: string;
		confirmLabel?: string;
	}): Promise<boolean> {
		confirmTitle.textContent = opts.title;
		confirmMsg.textContent = opts.message;
		confirmOk.textContent = opts.confirmLabel ?? "Confirm";
		return new Promise((resolve) => {
			const settle = (value: boolean) => {
				confirmOk.removeEventListener("click", onOk);
				confirmCancel.removeEventListener("click", onCancel);
				confirmDlg.removeEventListener("cancel", onCancel);
				confirmDlg.removeEventListener("click", onBackdrop);
				if (confirmDlg.open) confirmDlg.close();
				resolve(value);
			};
			const onOk = () => settle(true);
			const onCancel = (e: Event) => {
				e.preventDefault(); // let us run the close animation / control flow
				settle(false);
			};
			// Clicking the backdrop (outside the inner card) cancels.
			const onBackdrop = (e: MouseEvent) => {
				if (e.target === confirmDlg) settle(false);
			};
			confirmOk.addEventListener("click", onOk);
			confirmCancel.addEventListener("click", onCancel);
			confirmDlg.addEventListener("cancel", onCancel);
			confirmDlg.addEventListener("click", onBackdrop);
			confirmDlg.showModal();
			confirmCancel.focus(); // safe default focus for a destructive action
		});
	}

	// ── Export ────────────────────────────────────────────────
	async function exportPng() {
		const btn = root.querySelector<HTMLButtonElement>('[data-action="export"]')!;
		const original = btn.innerHTML;
		btn.disabled = true;
		btn.textContent = "Rendering…";

		// On a narrow (mobile) viewport the live board is a tall, narrow column, so
		// a direct capture exports a portrait PNG unlike the landscape image a
		// desktop user gets. In that case capture an OFF-SCREEN CLONE forced to the
		// desktop-width layout (see .tlm-export-wide in TierListMaker.astro) so the
		// output is consistent on every device. The visible board is never mutated
		// — no on-screen flash — and the desktop branch below is byte-for-byte the
		// same as before (it never builds a clone or adds the wide class).
		const narrow = boardEl.getBoundingClientRect().width < 640;
		let stage: HTMLElement | null = null;
		let target = boardEl;
		if (!narrow) boardEl.classList.add("exporting");

		try {
			const { toBlob } = await import("html-to-image");

			if (narrow) {
				stage = document.createElement("div");
				// The crop/shape CSS keys off a .tlm[data-crop] ancestor, so the clone
				// needs one to paint its tiles identically; mirror the live root's crop
				// (and mode) onto this wrapper.
				stage.className = "tlm";
				stage.dataset.crop = root.dataset.crop || "square";
				if (root.dataset.mode) stage.dataset.mode = root.dataset.mode;
				// Rendered (NOT display:none, which yields no box and loads no images)
				// but parked far off-screen, so nothing is ever visible to the user.
				stage.style.cssText = "position:fixed;left:-10000px;top:0;pointer-events:none;";
				const clone = boardEl.cloneNode(true) as HTMLElement;
				// Keep the id so the existing `#tlm-board.exporting` chrome-hiding rules
				// still match the clone; the duplicate id lives only for this render and
				// nothing queries the board by id in the meantime.
				clone.classList.add("exporting", "tlm-export-wide");
				stage.appendChild(clone);
				document.body.appendChild(stage);
				// The clone's <img>s are fresh nodes; let them decode before capture or
				// tiles come out blank. Bounded so a stalled image can't hang the export.
				await waitForImages(clone, 4000);
				target = clone;
			}

			// Render bigger + sharper than the on-screen board. We upscale to a
			// generous baseline width (so the PNG looks "zoomed" and generous even
			// from a narrow mobile viewport) and add a density boost on top. Text and
			// vector chrome re-rasterize at the target resolution, so it stays crisp;
			// photos are bounded by their own source resolution.
			const rect = target.getBoundingClientRect();
			const boardW = Math.max(1, Math.round(rect.width));
			const boardH = Math.max(1, Math.round(rect.height));
			const TARGET_W = 1600; // baseline export width in CSS px
			const DENSITY = 1.5; // extra sharpness multiplier
			let scale = Math.max(1, TARGET_W / boardW) * DENSITY;

			// Mobile-safe clamp: keep the output canvas under a conservative area
			// budget so iOS/Safari (~16.7M px hard cap) never silently produces a
			// blank/failed image. Scale down uniformly if we'd exceed it.
			const MAX_AREA = 16_000_000;
			if (boardW * boardH * scale * scale > MAX_AREA) {
				scale = Math.sqrt(MAX_AREA / (boardW * boardH));
			}

			// Match the export fill to the active theme's canvas so the board's
			// rounded corners blend in (white in light mode, near-black in dark).
			const canvasColor =
				getComputedStyle(document.documentElement)
					.getPropertyValue("--color-canvas")
					.trim() || "#ffffff";

			// toBlob over toPng: identical pixels (PNG is lossless), but it hands the
			// download a real file instead of a multi-megabyte data: URL in the href.
			// A full board at export scale is easily 10–40MB encoded as text, which
			// iOS Safari refuses to download.
			const blob = await toBlob(target, {
				// scale carries all of the density; keep pixelRatio at 1 so the output
				// size is exactly boardW*scale × boardH*scale (predictable, no surprise
				// retina doubling on top).
				pixelRatio: 1,
				width: boardW * scale,
				height: boardH * scale,
				style: {
					transform: `scale(${scale})`,
					transformOrigin: "top left",
					width: `${boardW}px`,
					height: `${boardH}px`,
				},
				backgroundColor: canvasColor,
				cacheBust: true,
			});
			if (!blob) throw new Error("export produced no image");
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.download = `${slug(state.title) || "tier-list"}.png`;
			a.href = url;
			a.click();
			// The download reads the blob asynchronously, so hold the URL briefly
			// rather than revoking it out from under the browser.
			setTimeout(() => URL.revokeObjectURL(url), 60_000);
		} catch (err) {
			console.error(err);
			window.alert("Sorry — export failed. Please try again.");
		} finally {
			// Tear the off-screen clone (narrow path) down, and drop the exporting
			// class the desktop path added. Both are no-ops for the other branch.
			stage?.remove();
			boardEl.classList.remove("exporting");
			btn.disabled = false;
			btn.innerHTML = original;
		}
	}

	// ── Drag & drop (pointer-based) ───────────────────────────
	let drag: {
		ids: string[];
		primary: HTMLElement;
		nodes: HTMLElement[];
		ghost: HTMLElement;
		offX: number;
		offY: number;
		moved: boolean;
		startX: number;
		startY: number;
		pointerId: number;
	} | null = null;

	function onPointerDown(e: PointerEvent) {
		if (e.button !== 0) return;
		const target = e.target as HTMLElement;
		if (target.closest(".tlm-remove")) return; // handled on click
		const itemEl = target.closest<HTMLElement>(".tlm-item");
		if (!itemEl) return;
		const id = itemEl.dataset.itemId!;
		const rect = itemEl.getBoundingClientRect();
		// If dragging a selected item within a multi-selection, move the whole set.
		const ids = selection.has(id) && selection.size > 1 ? orderIds([...selection]) : [id];
		const nodes = ids
			.map((x) => root.querySelector<HTMLElement>(`[data-item-id="${x}"]`))
			.filter((n): n is HTMLElement => !!n);
		drag = {
			ids,
			primary: itemEl,
			nodes,
			ghost: null as unknown as HTMLElement,
			offX: e.clientX - rect.left,
			offY: e.clientY - rect.top,
			moved: false,
			startX: e.clientX,
			startY: e.clientY,
			pointerId: e.pointerId,
		};
		itemEl.setPointerCapture?.(e.pointerId);
		window.addEventListener("pointermove", onPointerMove);
		window.addEventListener("pointerup", onPointerUp);
		window.addEventListener("pointercancel", onPointerUp);
	}

	function beginDrag(e: PointerEvent) {
		if (!drag) return;
		const rect = drag.primary.getBoundingClientRect();
		const ghost = drag.primary.cloneNode(true) as HTMLElement;
		ghost.classList.add("tlm-ghost");
		ghost.classList.remove("tlm-item", "selected");
		ghost.style.width = `${rect.width}px`;
		ghost.style.height = `${rect.height}px`;
		ghost.querySelector(".tlm-remove")?.remove();
		if (drag.ids.length > 1) {
			const badge = document.createElement("span");
			badge.textContent = String(drag.ids.length);
			badge.style.cssText =
				"position:absolute;top:-6px;right:-6px;min-width:18px;height:18px;padding:0 4px;border-radius:9px;background:#0070f3;color:#fff;font:600 11px/18px var(--font-mono);text-align:center;";
			ghost.appendChild(badge);
		}
		document.body.appendChild(ghost);
		drag.ghost = ghost;
		drag.nodes.forEach((n) => n.classList.add("dragging"));
		moveGhost(e);
	}

	function moveGhost(e: PointerEvent) {
		if (!drag?.ghost) return;
		drag.ghost.style.left = `${e.clientX - drag.offX}px`;
		drag.ghost.style.top = `${e.clientY - drag.offY}px`;
	}

	function onPointerMove(e: PointerEvent) {
		if (!drag) return;
		if (!drag.moved) {
			if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 6) return;
			drag.moved = true;
			beginDrag(e);
		}
		moveGhost(e);

		drag.ghost.style.visibility = "hidden";
		const under = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
		drag.ghost.style.visibility = "";
		const zone = under?.closest<HTMLElement>("[data-dropzone]");
		root.querySelectorAll(".drop-active").forEach((z) => z.classList.remove("drop-active"));
		if (!zone) return;
		zone.classList.add("drop-active");
		const ref = insertRef(zone, e.clientX, e.clientY);
		// Live-move the dragged nodes into position for tactile feedback.
		for (const n of drag.nodes) {
			if (ref === null) zone.appendChild(n);
			else zone.insertBefore(n, ref);
		}
	}

	function onPointerUp() {
		if (!drag) return;
		const wasMoved = drag.moved;
		drag.ghost?.remove();
		drag.nodes.forEach((n) => n.classList.remove("dragging"));
		root.querySelectorAll(".drop-active").forEach((z) => z.classList.remove("drop-active"));
		window.removeEventListener("pointermove", onPointerMove);
		window.removeEventListener("pointerup", onPointerUp);
		window.removeEventListener("pointercancel", onPointerUp);
		const primary = drag.primary;
		drag = null;
		if (wasMoved) {
			snapshot();
			syncFromDom();
		} else {
			toggleSelect(primary);
		}
	}

	// Nearest insertion reference within a wrapping flex zone.
	function insertRef(zone: HTMLElement, x: number, y: number): HTMLElement | null {
		const items = [...zone.querySelectorAll<HTMLElement>("[data-item-id]")].filter(
			(n) => !n.classList.contains("dragging")
		);
		let best: { d: number; el: HTMLElement; before: boolean } | null = null;
		for (const el of items) {
			const r = el.getBoundingClientRect();
			const cx = r.left + r.width / 2;
			const cy = r.top + r.height / 2;
			const d = Math.hypot(x - cx, y - cy);
			if (!best || d < best.d) {
				const before = y < r.top ? true : y > r.bottom ? false : x < cx;
				best = { d, el, before };
			}
		}
		if (!best) return null;
		return best.before ? best.el : best.el.nextElementSibling as HTMLElement | null;
	}

	// ── Selection ─────────────────────────────────────────────
	// The tip under the board doubles as the keyboard hint: it only advertises the
	// placement keys while there's something to place, so the shortcut is
	// discoverable without permanently occupying the UI.
	const tipIdle = root.querySelector<HTMLElement>("[data-tip-idle]");
	const tipSelected = root.querySelector<HTMLElement>("[data-tip-selected]");
	function updateTip() {
		if (!tipIdle || !tipSelected) return;
		const active = selection.size > 0;
		tipIdle.hidden = active;
		tipSelected.hidden = !active;
	}

	function toggleSelect(el: HTMLElement) {
		const id = el.dataset.itemId!;
		if (selection.has(id)) {
			selection.delete(id);
			el.classList.remove("selected");
		} else {
			selection.add(id);
			el.classList.add("selected");
		}
		updateTip();
	}
	function orderIds(ids: string[]): string[] {
		// Set membership, not Array.includes: this scans every tile on the board and
		// now runs on every keyboard placement as well as multi-item drags, so the
		// nested linear search was quietly quadratic on a large list.
		const wanted = new Set(ids);
		const order: string[] = [];
		root.querySelectorAll<HTMLElement>("[data-item-id]").forEach((n) => {
			const id = n.dataset.itemId!;
			if (wanted.has(id)) order.push(id);
		});
		return order;
	}
	function clearSelection() {
		selection.clear();
		root.querySelectorAll(".tlm-item.selected").forEach((n) => n.classList.remove("selected"));
		updateTip();
	}

	// ── Tier settings modal (rename · recolor · reorder · delete) ──
	const tsDlg = root.querySelector<HTMLDialogElement>("#tlm-tier-settings")!;
	const tsLabelInput = tsDlg.querySelector<HTMLInputElement>("[data-ts-label]")!;
	const tsSwatches = tsDlg.querySelector<HTMLElement>("[data-ts-swatches]")!;
	const tsCustom = tsDlg.querySelector<HTMLInputElement>("[data-ts-custom]")!;
	const tsUp = tsDlg.querySelector<HTMLButtonElement>("[data-ts-up]")!;
	const tsDown = tsDlg.querySelector<HTMLButtonElement>("[data-ts-down]")!;
	const tsDelete = tsDlg.querySelector<HTMLButtonElement>("[data-ts-delete]")!;
	let tsTierId: string | null = null;
	let tsLabelDirty = false;

	// Build the swatch grid once.
	for (const c of SWATCHES) {
		const b = document.createElement("button");
		b.type = "button";
		b.className = "tlm-swatch";
		b.dataset.color = c;
		b.style.background = c;
		b.setAttribute("aria-label", `Color ${c}`);
		b.setAttribute("aria-pressed", "false");
		tsSwatches.appendChild(b);
	}

	function openTierSettings(tierId: string) {
		tsTierId = tierId;
		tsLabelDirty = false;
		syncTierSettings();
		tsDlg.showModal();
		tsLabelInput.focus();
		tsLabelInput.select();
	}
	// Re-sync the modal UI to the current tier state (after any change).
	function syncTierSettings() {
		const tier = state.tiers.find((t) => t.id === tsTierId);
		if (!tier) {
			if (tsDlg.open) tsDlg.close();
			return;
		}
		tsLabelInput.value = tier.label;
		tsCustom.value = /^#[0-9a-f]{6}$/i.test(tier.color) ? tier.color : "#cccccc";
		tsSwatches.querySelectorAll<HTMLElement>(".tlm-swatch").forEach((b) => {
			b.setAttribute(
				"aria-pressed",
				String((b.dataset.color || "").toLowerCase() === tier.color.toLowerCase())
			);
		});
		const idx = state.tiers.findIndex((t) => t.id === tsTierId);
		tsUp.disabled = idx <= 0;
		tsDown.disabled = idx >= state.tiers.length - 1;
	}

	tsSwatches.addEventListener("click", (e) => {
		const b = (e.target as HTMLElement).closest<HTMLElement>(".tlm-swatch");
		if (!b || !tsTierId) return;
		recolorTier(tsTierId, b.dataset.color!);
		syncTierSettings();
	});
	tsCustom.addEventListener("change", () => {
		if (!tsTierId) return;
		recolorTier(tsTierId, tsCustom.value);
		syncTierSettings();
	});

	// Rename — one snapshot per modal session; live board update while typing.
	tsLabelInput.addEventListener("input", () => {
		const tier = state.tiers.find((t) => t.id === tsTierId);
		if (!tier) return;
		if (!tsLabelDirty) {
			snapshot();
			tsLabelDirty = true;
		}
		tier.label = tsLabelInput.value;
		const span = root.querySelector<HTMLElement>(`[data-tier-id="${tsTierId}"] .tlm-label-text`);
		if (span) span.textContent = tier.label;
		// Renaming is the one tier edit that updates the board in place instead of
		// re-rendering (so typing stays live), so it's also the one that has to poke
		// the Reset button itself — a renamed tier is something Reset can now undo,
		// even on a board with no items on it at all.
		updateResetBtn();
		persist();
	});

	tsUp.addEventListener("click", () => {
		if (!tsTierId) return;
		moveTier(tsTierId, -1);
		syncTierSettings();
	});
	tsDown.addEventListener("click", () => {
		if (!tsTierId) return;
		moveTier(tsTierId, 1);
		syncTierSettings();
	});
	tsDelete.addEventListener("click", () => {
		if (tsTierId) deleteTier(tsTierId);
		tsDlg.close();
	});
	// Done / X / backdrop all just close (each change already persisted).
	tsDlg.addEventListener("click", (e) => {
		const t = e.target as HTMLElement;
		if (t === tsDlg || t.closest("[data-ts-done]") || t.closest("[data-ts-close]")) tsDlg.close();
	});

	// ── Add-text modal (batch: one item per line) ─────────────
	const atDlg = root.querySelector<HTMLDialogElement>("#tlm-add-text")!;
	const atInput = atDlg.querySelector<HTMLTextAreaElement>("[data-at-input]")!;
	const atCount = atDlg.querySelector<HTMLElement>("[data-at-count]")!;
	const atAdd = atDlg.querySelector<HTMLButtonElement>("[data-at-add]")!;

	const parseLines = (v: string): string[] =>
		v.split(/\r?\n/).map((s) => s.trim().slice(0, 60)).filter(Boolean);

	function refreshAtCount() {
		const n = parseLines(atInput.value).length;
		atCount.textContent = n ? `${n} item${n === 1 ? "" : "s"} ready` : "";
		atAdd.disabled = n === 0;
		atAdd.textContent = n > 1 ? `Add ${n} items` : "Add item";
	}
	function openAddText() {
		atInput.value = "";
		refreshAtCount();
		atDlg.showModal();
		atInput.focus();
	}
	function commitAddText() {
		const lines = parseLines(atInput.value);
		if (!lines.length) return;
		addTexts(lines);
		atDlg.close();
	}
	atInput.addEventListener("input", refreshAtCount);
	// Ctrl/Cmd+Enter submits without reaching for the mouse.
	atInput.addEventListener("keydown", (e) => {
		if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
			e.preventDefault();
			commitAddText();
		}
	});
	atAdd.addEventListener("click", commitAddText);
	atDlg.addEventListener("click", (e) => {
		const t = e.target as HTMLElement;
		if (t === atDlg || t.closest("[data-at-cancel]") || t.closest("[data-at-close]")) atDlg.close();
	});

	// ── Inline quick-add (one item at a time, keeps focus for rapid entry) ──
	const quickForm = root.querySelector<HTMLFormElement>("[data-quick-add]");
	const quickInput = root.querySelector<HTMLInputElement>("[data-quick-add-input]");
	if (quickForm && quickInput) {
		quickForm.addEventListener("submit", (e) => {
			e.preventDefault();
			const value = quickInput.value;
			quickInput.value = "";
			addTexts([value]);
			quickInput.focus();
		});
	}

	// ── Focus (full-screen) mode ──────────────────────────────
	// A per-session view state: lifts the tool into a fixed full-viewport overlay
	// (CSS does the layout; see .tlm-focus in TierListMaker.astro) with the site
	// chrome out of the way, for distraction-free ranking. Deliberately NOT
	// persisted — it's a transient "expand this now" action, not a mode to trap
	// someone in on their next visit. Desktop only: the button is hidden below sm.
	// The board-title "enter" button; the toolbar "Exit" button is a separate
	// control that only shows in focus mode. Both fire the same toggle-focus action.
	const focusBtn = root.querySelector<HTMLButtonElement>('.tlm-focus-btn');
	const isFocus = () => root.classList.contains("tlm-focus");
	function setFocus(on: boolean) {
		root.classList.toggle("tlm-focus", on);
		// The class on <html> is what locks the page behind the overlay from
		// scrolling (see the :global rule in the component styles).
		document.documentElement.classList.toggle("tlm-focus-lock", on);
		focusBtn?.setAttribute("aria-pressed", String(on));
	}
	// Shrinking past sm hides the toggle button, which would strand someone in
	// focus mode with no way out — so drop back to the normal layout if it happens.
	const narrow = window.matchMedia("(max-width: 639px)");
	narrow.addEventListener("change", () => {
		if (narrow.matches && isFocus()) setFocus(false);
	});

	// ── Event wiring ──────────────────────────────────────────
	root.addEventListener("pointerdown", onPointerDown);

	root.addEventListener("click", (e) => {
		const target = e.target as HTMLElement;
		const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
		if (action) {
			// Typed as a lookup of arbitrary strings, because `action` comes from a
			// data attribute in the markup — the compiler can't know it's one of these
			// keys, and the `?.()` already handles a name with no handler.
			const actions: Record<string, () => void> = {
				"add-image": () => fileInput.click(),
				"add-text": openAddText,
				"add-tier": addTier,
				"clear-items": clearPool,
				"toggle-focus": () => setFocus(!isFocus()),
				undo,
				redo,
				reset,
				export: exportPng,
			};
			actions[action]?.();
			return;
		}
		if (target.closest(".tlm-remove")) {
			const itemEl = target.closest<HTMLElement>(".tlm-item")!;
			removeItems([itemEl.dataset.itemId!]);
			return;
		}
		if (target.closest("[data-tier-settings]")) {
			const tierEl = target.closest<HTMLElement>("[data-tier-id]");
			if (tierEl) openTierSettings(tierEl.dataset.tierId!);
		}
	});

	// Tier label editing (contenteditable) — one snapshot per edit session, taken
	// on the FIRST KEYSTROKE rather than on focus. Snapshotting on focus meant
	// clicking a label and clicking away banked an undo step describing no change,
	// so the next Ctrl+Z looked broken.
	let labelDirty = false;
	tiersEl.addEventListener("focusin", (e) => {
		if (!(e.target as HTMLElement).classList.contains("tlm-label-text")) return;
		labelDirty = false;
	});
	tiersEl.addEventListener("input", (e) => {
		const t = e.target as HTMLElement;
		if (!t.classList.contains("tlm-label-text")) return;
		const tierId = t.closest<HTMLElement>("[data-tier-id]")!.dataset.tierId!;
		const tier = state.tiers.find((x) => x.id === tierId);
		if (!tier) return;
		if (!labelDirty) {
			snapshot(); // `tier.label` is still the pre-edit value at this point
			labelDirty = true;
		}
		// contenteditable has no maxlength attribute, so enforce the same cap the
		// tier-settings input uses — otherwise the same field accepts 200 characters
		// one way and 24 the other. Rewriting the text collapses the caret to the
		// start, so put it back where the user was typing.
		let text = t.textContent ?? "";
		if (text.length > MAX_TIER_LABEL) {
			text = text.slice(0, MAX_TIER_LABEL);
			t.textContent = text;
			caretToEnd(t);
		}
		tier.label = text;
	});
	tiersEl.addEventListener("focusout", (e) => {
		if (!(e.target as HTMLElement).classList.contains("tlm-label-text")) return;
		labelDirty = false;
		persist();
	});
	tiersEl.addEventListener("keydown", (e) => {
		const t = e.target as HTMLElement;
		if (t.classList.contains("tlm-label-text") && e.key === "Enter") {
			e.preventDefault();
			t.blur();
		}
	});

	// Same first-keystroke rule as the tier labels above.
	let titleDirty = false;
	titleEl.addEventListener("focus", () => {
		titleDirty = false;
	});
	titleEl.addEventListener("input", () => {
		if (!titleDirty) {
			snapshot(); // `state.title` is still the pre-edit value at this point
			titleDirty = true;
		}
		state.title = titleEl.value;
	});
	titleEl.addEventListener("change", persist);

	// Image ingestion (file picker, clipboard paste, desktop file drop) is only
	// wired up for the full tool — the text-only tool has no image chrome.
	if (!textOnly) {
		fileInput.addEventListener("change", () => {
			if (fileInput.files) addImages(fileInput.files);
			fileInput.value = "";
		});

		// Paste images from clipboard straight into the pool
		window.addEventListener("paste", (e) => {
			const files = [...(e.clipboardData?.items ?? [])]
				.filter((i) => i.type.startsWith("image/"))
				.map((i) => i.getAsFile())
				.filter((f): f is File => !!f);
			if (files.length) addImages(files);
		});

		// Drag image files from the desktop onto the board
		root.addEventListener("dragover", (e) => {
			if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
		});
		root.addEventListener("drop", (e) => {
			if (e.dataTransfer?.files.length) {
				e.preventDefault();
				addImages(e.dataTransfer.files);
			}
		});
	}

	// Image search box (web or catalog). The provider module is loaded lazily on
	// first interaction so it costs nothing at initial page load. tierlist.ts owns
	// the form submit; search.ts owns fetching + rendering results + click-to-add.
	if (!textOnly && root.dataset.search) {
		const form = root.querySelector<HTMLFormElement>("[data-search-form]");
		const input = root.querySelector<HTMLInputElement>("[data-search-input]");
		const results = root.querySelector<HTMLElement>("[data-search-results]");
		if (form && input && results) {
			let searcher: { run: (q: string) => void } | null = null;
			let booting: Promise<void> | null = null;
			const ensure = () => {
				if (searcher) return Promise.resolve();
				if (!booting) {
					booting = import("./search").then(({ mountSearch }) => {
						searcher = mountSearch({
							input,
							results,
							mode: root.dataset.search === "catalog" ? "catalog" : "web",
							catalogUrl: root.dataset.catalog || null,
							onPick: (r) => addImageUrl(r.image, r.name),
						});
					});
				}
				return booting;
			};
			// Preload the module the moment the user shows intent, so the first
			// search feels instant.
			input.addEventListener("focus", ensure, { once: true });
			form.addEventListener("submit", async (e) => {
				e.preventDefault();
				const q = input.value.trim();
				if (!q) return;
				await ensure();
				searcher?.run(q);
			});
		}
	}

	// Keyboard shortcuts
	window.addEventListener("keydown", (e) => {
		const target = e.target as HTMLElement | null;
		const editing =
			target?.isContentEditable || ["INPUT", "TEXTAREA"].includes(target?.tagName ?? "");
		if (editing) return;
		// A modal owns the keyboard while it's open — otherwise Delete or a digit
		// would quietly rearrange the board behind it. (Esc still closes the dialog
		// natively.)
		if (root.querySelector("dialog[open]")) return;

		const mod = e.ctrlKey || e.metaKey;
		const focusedItem = target?.closest<HTMLElement>(".tlm-item") ?? null;

		if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
			e.preventDefault();
			undo();
			return;
		}
		if (mod && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) {
			e.preventDefault();
			redo();
			return;
		}
		if (mod || e.altKey) return; // leave browser/OS combos alone

		// Enter/Space selects the focused tile, matching its role="button".
		if ((e.key === "Enter" || e.key === " ") && focusedItem) {
			e.preventDefault(); // Space would otherwise scroll the page
			toggleSelect(focusedItem);
			return;
		}
		// Digits place items: 1–9 pick a tier by position, 0 sends back to the pool.
		// Without a way back out, keyboard placement would be one-way.
		if (/^[0-9]$/.test(e.key)) {
			// Same rule as dragging (see onPointerDown): acting on a tile that's part
			// of a multi-selection moves the whole set, but a tile you've merely
			// tabbed to moves alone. Anything else would mean focusing an unselected
			// item and watching a different item fly across the board.
			const focusedId = focusedItem?.dataset.itemId;
			const ids = focusedId
				? selection.has(focusedId) && selection.size > 1
					? [...selection]
					: [focusedId]
				: [...selection];
			if (!ids.length) return;
			const zone = e.key === "0" ? "pool" : state.tiers[Number(e.key) - 1]?.id;
			if (!zone) return; // fewer tiers than that
			e.preventDefault();
			moveItemsToZone(ids, zone);
			return;
		}
		if ((e.key === "Delete" || e.key === "Backspace") && selection.size) {
			e.preventDefault();
			removeItems([...selection]);
		} else if (e.key === "Escape") {
			// One key, two escalating jobs: clear a selection if there is one, and
			// otherwise back out of focus mode. That ordering keeps Esc-to-deselect
			// working inside the overlay without also kicking you out of it.
			if (selection.size) clearSelection();
			else if (isFocus()) setFocus(false);
		}
	});

	// Clicking empty canvas clears selection
	root.addEventListener("pointerdown", (e) => {
		const t = e.target as HTMLElement;
		if (!t.closest(".tlm-item") && !t.closest("[data-action]")) clearSelection();
	});

	if (adoptSSR) {
		// The default board is already in the DOM (server-rendered). Just wire up
		// the dynamic bits the server can't know; no re-render, no shift.
		updatePoolCount();
		updateUndoRedo();
	} else {
		render();
	}
	// Uploaded image bytes come from IndexedDB, which is asynchronous — so they
	// arrive just after first paint. That costs nothing in layout terms: the board
	// structure came from localStorage synchronously above, and every tile is
	// already sized by CSS (or by the stored aspect ratio in "No crop" mode). This
	// only paints pixels into boxes that are already the right shape.
	hydrateImages();
	window.addEventListener("beforeunload", persist);
}

// ── Helpers ──────────────────────────────────────────────────
/** Put the caret at the end of a contenteditable, after rewriting its text. */
function caretToEnd(el: HTMLElement) {
	const sel = window.getSelection();
	if (!sel) return;
	const range = document.createRange();
	range.selectNodeContents(el);
	range.collapse(false);
	sel.removeAllRanges();
	sel.addRange(range);
}

function slug(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50);
}

/** Resolve once every <img> under `scope` has finished loading (or errored), so
 *  a freshly cloned board can be rasterized without blank tiles. Bounded by
 *  `timeout` ms so a single stalled image can never hang the export. */
function waitForImages(scope: HTMLElement, timeout: number): Promise<void> {
	const pending = [...scope.querySelectorAll("img")].filter(
		(img) => !(img.complete && img.naturalWidth > 0)
	);
	if (!pending.length) return Promise.resolve();
	const settled = Promise.all(
		pending.map(
			(img) =>
				new Promise<void>((res) => {
					img.addEventListener("load", () => res(), { once: true });
					img.addEventListener("error", () => res(), { once: true });
				})
		)
	).then(() => undefined);
	const capped = new Promise<void>((res) => setTimeout(res, timeout));
	return Promise.race([settled, capped]);
}
