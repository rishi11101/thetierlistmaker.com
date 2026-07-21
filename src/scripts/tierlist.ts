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
	DEMO_ITEMS,
	TEXT_DEMO_ITEMS,
	buildDefaultState,
	pickTextColor,
} from "./tierlist-defaults";

const SWATCHES = [
	"#ff7a7a", "#ffb066", "#ffde68", "#9be17f", "#6cc4f5", "#b98be6",
	"#ff4d4d", "#f5a623", "#f9cb28", "#00dfd8", "#007cf0", "#7928ca",
	"#ff0080", "#50e3c2", "#171717", "#8f8f8f", "#c7c7c7", "#ffffff",
];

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
	const tierTpl = document.querySelector<HTMLTemplateElement>("#tlm-tier-tpl")!;

	// Text-only mode (set on the root by the component) hides all image chrome and
	// seeds the pool with text examples. Each tool persists under its own key so
	// the image and text boards never overwrite one another.
	const textOnly = root.dataset.mode === "text";
	const STORAGE_KEY = root.dataset.storageKey || "tlm-state-v1";
	const demoItems = textOnly ? TEXT_DEMO_ITEMS : DEMO_ITEMS;

	const saved = load();
	// No saved state → the server-rendered default board is already on the page;
	// adopt it (skip the initial render) to avoid any first-paint flash/shift.
	const adoptSSR = saved === null;
	let state: State = saved ?? buildDefaultState(demoItems);
	const undoStack: string[] = [];
	const redoStack: string[] = [];
	const selection = new Set<string>();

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
			localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
		} catch {
			/* quota / private mode — ignore */
		}
	}
	function snapshot() {
		undoStack.push(JSON.stringify(state));
		if (undoStack.length > 60) undoStack.shift();
		redoStack.length = 0;
		updateUndoRedo();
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
			img.src = item.src!;
			img.alt = "";
			img.width = 80;
			img.height = 80;
			img.draggable = false;
			// Smart crop: focus object-position on the detected subject so
			// square/round/landscape crops frame the content, not the center.
			if (item.focal) img.style.objectPosition = `${item.focal.x}% ${item.focal.y}%`;
			// Aspect drives the "No crop" tile width (definite, avoids clipping).
			if (item.aspect) el.style.setProperty("--tlm-aspect", String(item.aspect));
			if (!item.focal || !item.aspect) ensureImageMeta(item);
			el.appendChild(img);
			el.setAttribute("aria-label", "Image item");
		} else {
			const span = document.createElement("span");
			span.className = "tlm-item-text";
			span.textContent = item.text ?? "";
			el.appendChild(span);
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
	const focalPending = new Set<string>();
	function ensureImageMeta(item: Item) {
		if (!item.src || (item.focal && item.aspect) || focalPending.has(item.id)) return;
		focalPending.add(item.id);
		computeImageMeta(item.src).then((meta) => {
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
			persist();
		});
	}

	// Aspect ratio + weighted centroid of "interesting" pixels (saturation +
	// edge energy). Downscales to ≤48px for speed; falls back on any failure.
	function computeImageMeta(
		src: string
	): Promise<{ focal: { x: number; y: number }; aspect: number }> {
		return new Promise((resolve) => {
			const fallback = { focal: { x: 50, y: 50 }, aspect: 1 };
			const img = new Image();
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
					if (!ctx) return resolve({ focal: { x: 50, y: 50 }, aspect });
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
					if (sw <= 0) return resolve({ focal: { x: 50, y: 50 }, aspect });
					resolve({
						focal: {
							x: Math.round(Math.min(100, Math.max(0, (sx / sw / (w - 1 || 1)) * 100))),
							y: Math.round(Math.min(100, Math.max(0, (sy / sw / (h - 1 || 1)) * 100))),
						},
						aspect,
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
		// "Clear all" wipes every item on the board, so enable it whenever any exist.
		if (clearBtn) clearBtn.disabled = Object.keys(state.items).length === 0;
		updatePoolPlaceholder(n === 0);
		updatePoolAddTile(n === 0);
	}

	// Persistent "+" tile shown alongside existing pool items so users can add more
	// without reaching for the toolbar. Hidden when the pool is empty (the larger
	// placeholder already offers that). Always kept as the pool's last child, and
	// excluded from drag (no .tlm-item) and export (.no-export).
	function updatePoolAddTile(empty: boolean) {
		const existing = poolEl.querySelector<HTMLElement>("[data-pool-add]");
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
					'<span class="text-sm font-medium">Click to add a text item</span>'
				: '<svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4m0 0 4 4m-4-4-4 4"/><path d="M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/></svg>' +
					'<span class="text-sm font-medium">Drop images here or click to upload</span>';
			poolEl.appendChild(ph);
		} else if (!empty && existing) {
			existing.remove();
		}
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
	function addImages(files: FileList | File[]) {
		const imgs = [...files].filter((f) => f.type.startsWith("image/"));
		if (!imgs.length) return;
		snapshot();
		let pending = imgs.length;
		imgs.forEach((file) => {
			const reader = new FileReader();
			reader.onload = () => {
				addItem({ id: uid(), kind: "image", src: String(reader.result) });
				if (--pending === 0) {
					render();
					persist();
				}
			};
			reader.readAsDataURL(file);
		});
	}
	// Add a single image by URL (from the search box — a remote Wikipedia thumb or
	// a self-hosted catalog image). Mirrors addImages but for one already-hosted
	// URL, so it flows through the same render/persist/undo pipeline.
	function addImageUrl(src: string) {
		if (!src) return;
		snapshot();
		addItem({ id: uid(), kind: "image", src });
		render();
		persist();
	}
	// Add one or many text items in a single undo step. Each line becomes an item;
	// blanks are dropped and each is capped at 60 chars. Shared by the inline
	// quick-add box and the batch "Add text" modal.
	function addTexts(texts: string[]) {
		const clean = texts.map((t) => t.trim().slice(0, 60)).filter(Boolean);
		if (!clean.length) return;
		snapshot();
		for (const text of clean) addItem({ id: uid(), kind: "text", text });
		render();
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

	function removeItems(ids: string[]) {
		if (!ids.length) return;
		snapshot();
		for (const id of ids) {
			delete state.items[id];
			for (const zid of Object.keys(state.placement)) {
				state.placement[zid] = state.placement[zid].filter((x) => x !== id);
			}
			selection.delete(id);
		}
		render();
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

	async function clearItems() {
		if (Object.keys(state.items).length === 0) return;
		const ok = await confirmDialog({
			title: "Clear all items?",
			message:
				"This removes every image and text item from the board. Your tiers stay. You can undo this with Ctrl+Z.",
			confirmLabel: "Clear all",
		});
		if (!ok) return;
		snapshot();
		state.items = {};
		for (const zid of Object.keys(state.placement)) state.placement[zid] = [];
		selection.clear();
		render();
		persist();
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
		boardEl.classList.add("exporting");
		try {
			const { toPng } = await import("html-to-image");

			// Render bigger + sharper than the on-screen board. We upscale to a
			// generous baseline width (so the PNG looks "zoomed" and generous even
			// from a narrow mobile viewport) and add a density boost on top. Text and
			// vector chrome re-rasterize at the target resolution, so it stays crisp;
			// photos are bounded by their own source resolution.
			const rect = boardEl.getBoundingClientRect();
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

			const dataUrl = await toPng(boardEl, {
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
			const a = document.createElement("a");
			a.download = `${slug(state.title) || "tier-list"}.png`;
			a.href = dataUrl;
			a.click();
		} catch (err) {
			console.error(err);
			window.alert("Sorry — export failed. Please try again.");
		} finally {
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
	function toggleSelect(el: HTMLElement) {
		const id = el.dataset.itemId!;
		if (selection.has(id)) {
			selection.delete(id);
			el.classList.remove("selected");
		} else {
			selection.add(id);
			el.classList.add("selected");
		}
	}
	function orderIds(ids: string[]): string[] {
		const order: string[] = [];
		root.querySelectorAll<HTMLElement>("[data-item-id]").forEach((n) => {
			if (ids.includes(n.dataset.itemId!)) order.push(n.dataset.itemId!);
		});
		return order;
	}
	function clearSelection() {
		selection.clear();
		root.querySelectorAll(".tlm-item.selected").forEach((n) => n.classList.remove("selected"));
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

	// ── Event wiring ──────────────────────────────────────────
	root.addEventListener("pointerdown", onPointerDown);

	root.addEventListener("click", (e) => {
		const target = e.target as HTMLElement;
		const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
		if (action) {
			({
				"add-image": () => fileInput.click(),
				"add-text": openAddText,
				"add-tier": addTier,
				"clear-items": clearItems,
				undo,
				redo,
				reset,
				export: exportPng,
			})[action]?.();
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

	// Tier label editing (contenteditable) — snapshot once per edit session,
	// and only when a label (not a tier control button) gains focus.
	let labelDirty = false;
	tiersEl.addEventListener("focusin", (e) => {
		if (!(e.target as HTMLElement).classList.contains("tlm-label-text")) return;
		if (!labelDirty) {
			snapshot();
			labelDirty = true;
		}
	});
	tiersEl.addEventListener("input", (e) => {
		const t = e.target as HTMLElement;
		if (!t.classList.contains("tlm-label-text")) return;
		const tierId = t.closest<HTMLElement>("[data-tier-id]")!.dataset.tierId!;
		const tier = state.tiers.find((x) => x.id === tierId);
		if (tier) tier.label = t.textContent ?? "";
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

	titleEl.addEventListener("focus", () => snapshot());
	titleEl.addEventListener("input", () => {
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
							onPick: (r) => addImageUrl(r.image),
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
		const editing =
			(e.target as HTMLElement)?.isContentEditable ||
			["INPUT", "TEXTAREA"].includes((e.target as HTMLElement)?.tagName);
		if (editing) return;
		const mod = e.ctrlKey || e.metaKey;
		if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
			e.preventDefault();
			undo();
		} else if (mod && (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey))) {
			e.preventDefault();
			redo();
		} else if ((e.key === "Delete" || e.key === "Backspace") && selection.size) {
			e.preventDefault();
			removeItems([...selection]);
		} else if (e.key === "Escape") {
			clearSelection();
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
	window.addEventListener("beforeunload", persist);
}

// ── Helpers ──────────────────────────────────────────────────
function slug(s: string): string {
	return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50);
}
