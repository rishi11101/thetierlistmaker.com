/* image-store.ts — durable storage for uploaded image bytes.
 *
 * WHY THIS EXISTS
 * Uploaded images used to live inside the board state in localStorage, as base64
 * data URLs. localStorage caps at ~5MB and base64 inflates bytes by a third, so a
 * handful of phone photos filled it — and the write failed *silently*, so the tool
 * kept promising "saved in your browser" while saving nothing.
 *
 * THE SPLIT
 *   localStorage → the board itself (tiers, placement, item metadata). A couple of
 *                  KB even for a huge board, and crucially SYNCHRONOUS, so the
 *                  saved board still renders in the first paint with no shift.
 *   IndexedDB    → the image bytes only, keyed per item. Hundreds of MB available,
 *                  and loaded a moment later into tiles that are already sized, so
 *                  arriving late costs no layout shift.
 *
 * Everything here degrades quietly: if IndexedDB is unavailable (private mode,
 * blocked storage) every call resolves to a miss and the tool still works for the
 * session — it just can't carry uploads across a reload, which the caller reports.
 */

const DB_NAME = "tlm-images";
const STORE = "images";

/** Longest edge kept for an uploaded image, in pixels.
 *
 * The export renders the board at a fixed target size, so an uploaded image is
 * never drawn larger than ~1130px (the widest case: a phone-width export in "No
 * crop" mode, where a tile can reach 11rem). 1280 clears that with margin, which
 * is why shrinking to it is invisible in the PNG while cutting a typical 4000px
 * phone photo down by ~10x. */
const MAX_DIM = 1280;

/** Below this, an already-small image is stored as-is rather than re-encoded —
 * no point spending quality on a file that isn't the problem. */
const RECOMPRESS_OVER_BYTES = 400_000;

let dbPromise: Promise<IDBDatabase | null> | null = null;

/** Hard ceiling on any single storage operation.
 *
 * IndexedDB can wedge in ways that fire NO event at all — a pending
 * deleteDatabase, or another tab holding an older version open, can leave
 * `open()` pending forever without even an `onblocked`. Callers await these
 * promises inside user actions, so an unbounded wait would strand an upload
 * half-finished and silent. Every path below is therefore time-boxed: on expiry
 * we report failure, the caller warns the user, and the tool keeps working
 * in-memory for the session. */
const OP_TIMEOUT_MS = 4000;

function withTimeout<T>(p: Promise<T>, fallback: T): Promise<T> {
	return new Promise((resolve) => {
		let done = false;
		const finish = (v: T) => {
			if (done) return;
			done = true;
			resolve(v);
		};
		const timer = setTimeout(() => finish(fallback), OP_TIMEOUT_MS);
		p.then((v) => {
			clearTimeout(timer);
			finish(v);
		}).catch(() => {
			clearTimeout(timer);
			finish(fallback);
		});
	});
}

function requestOpen(version?: number): Promise<IDBDatabase | null> {
	return new Promise((resolve) => {
		try {
			if (typeof indexedDB === "undefined") return resolve(null);
			const req = version === undefined ? indexedDB.open(DB_NAME) : indexedDB.open(DB_NAME, version);
			req.onupgradeneeded = () => {
				const db = req.result;
				if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
			};
			req.onsuccess = () => resolve(req.result);
			req.onerror = () => resolve(null);
			req.onblocked = () => resolve(null);
		} catch {
			resolve(null);
		}
	});
}

async function connect(): Promise<IDBDatabase | null> {
	// Deliberately opened WITHOUT a version. Naming a fixed version is a trap: the
	// self-heal below may have already bumped this database past it, and asking for
	// a LOWER version than exists fails outright with VersionError — permanently,
	// on every subsequent load. Opening versionless takes whatever is there, and
	// still creates the store on a first run because a brand-new database fires
	// onupgradeneeded at version 1.
	let db = await requestOpen();
	if (!db) return null;
	// SELF-HEAL: the database can exist while the store inside it does not — an
	// upgrade that was interrupted half-way, or anything that opened this database
	// name WITHOUT a version number, which creates it empty. The version then looks
	// current, so no upgrade is triggered, and every read and write fails forever
	// with NotFoundError — surfacing to the user as a permanent, inexplicable
	// "couldn't be saved". Bumping the version forces an upgrade that builds the
	// missing store, so a broken database repairs itself on the next load.
	if (!db.objectStoreNames.contains(STORE)) {
		const next = db.version + 1;
		db.close();
		db = await requestOpen(next);
		if (!db || !db.objectStoreNames.contains(STORE)) return null;
	}
	const conn = db;
	// If another tab needs to upgrade the schema, step aside instead of blocking it
	// indefinitely; the next call reopens.
	conn.onversionchange = () => {
		conn.close();
		dbPromise = null;
	};
	return conn;
}

function openDB(): Promise<IDBDatabase | null> {
	if (dbPromise) return dbPromise;
	dbPromise = withTimeout(connect(), null).then((db) => {
		// A failed or timed-out open leaves nothing cached, so a later action can
		// try again once whatever was blocking it clears.
		if (!db) dbPromise = null;
		return db;
	});
	return dbPromise;
}

function runTx<T>(
	mode: IDBTransactionMode,
	fn: (store: IDBObjectStore) => IDBRequest<T> | null
): Promise<T | null> {
	const work = openDB().then(
		(db) =>
			new Promise<T | null>((resolve) => {
				if (!db) return resolve(null);
				try {
					const tx = db.transaction(STORE, mode);
					const req = fn(tx.objectStore(STORE));
					if (!req) return resolve(null);
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => resolve(null);
					tx.onabort = () => resolve(null); // quota exceeded lands here
				} catch {
					resolve(null);
				}
			})
	);
	return withTimeout(work, null);
}

/** Fetch many images in one transaction. Missing keys are simply absent. */
export async function getImages(keys: string[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (!keys.length) return out;
	const db = await openDB();
	if (!db) return out;
	const work = new Promise<Map<string, string>>((resolve) => {
		try {
			const tx = db.transaction(STORE, "readonly");
			const store = tx.objectStore(STORE);
			for (const key of keys) {
				const req = store.get(key);
				req.onsuccess = () => {
					if (typeof req.result === "string") out.set(key, req.result);
				};
			}
			tx.oncomplete = () => resolve(out);
			tx.onerror = () => resolve(out);
			tx.onabort = () => resolve(out);
		} catch {
			resolve(out);
		}
	});
	// `out` is filled in place, so a timeout still returns whatever arrived.
	return withTimeout(work, out);
}

/** Store one image. Returns false if it couldn't be persisted (quota, no DB). */
export async function putImage(key: string, dataUrl: string): Promise<boolean> {
	const res = await runTx("readwrite", (store) => store.put(dataUrl, key));
	return res !== null;
}

/** Remove images that the board no longer references. Best-effort. */
export async function deleteImages(keys: string[]): Promise<void> {
	if (!keys.length) return;
	const db = await openDB();
	if (!db) return;
	try {
		const tx = db.transaction(STORE, "readwrite");
		const store = tx.objectStore(STORE);
		for (const key of keys) store.delete(key);
	} catch {
		/* best-effort */
	}
}

/** Every key currently held, so the caller can sweep orphans at startup. */
export async function allKeys(): Promise<string[]> {
	const res = await runTx<IDBValidKey[]>("readonly", (store) => store.getAllKeys());
	return (res ?? []).filter((k): k is string => typeof k === "string");
}

/** True when images can actually outlive the tab. */
export async function isAvailable(): Promise<boolean> {
	return (await openDB()) !== null;
}

// ── Compression ────────────────────────────────────────────────
/** Decode a file to a bitmap, preferring createImageBitmap and falling back to
 * an <img> for browsers (and file types) it won't take. */
async function decode(file: File): Promise<{ src: CanvasImageSource; w: number; h: number } | null> {
	try {
		const bmp = await createImageBitmap(file);
		return { src: bmp, w: bmp.width, h: bmp.height };
	} catch {
		/* fall through */
	}
	return new Promise((resolve) => {
		const url = URL.createObjectURL(file);
		const img = new Image();
		img.onload = () => {
			URL.revokeObjectURL(url);
			resolve(img.naturalWidth ? { src: img, w: img.naturalWidth, h: img.naturalHeight } : null);
		};
		img.onerror = () => {
			URL.revokeObjectURL(url);
			resolve(null);
		};
		img.src = url;
	});
}

function readAsDataUrl(file: Blob): Promise<string | null> {
	return new Promise((resolve) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => resolve(null);
		reader.readAsDataURL(file);
	});
}

/**
 * Shrink an uploaded image to something worth storing, as a data URL.
 *
 * WebP (not JPEG) because tier list items are frequently logos and cut-outs with
 * transparency, which JPEG would fill with black. Browsers that can't encode WebP
 * fall back to PNG automatically via toDataURL, which is still a win because the
 * pixels have already been scaled down.
 *
 * Returns null only if the file could not be decoded at all, so the caller can
 * skip it instead of adding a broken tile.
 */
export async function prepareImage(file: File): Promise<string | null> {
	const decoded = await decode(file);
	if (!decoded) return null;
	const { src, w, h } = decoded;
	const scale = Math.min(1, MAX_DIM / Math.max(w, h));

	// Already small enough, and not heavy enough to be worth re-encoding — keep the
	// original bytes rather than paying a generation of lossy quality for nothing.
	if (scale === 1 && file.size <= RECOMPRESS_OVER_BYTES) {
		const asIs = await readAsDataUrl(file);
		if (asIs) {
			if ("close" in src) (src as ImageBitmap).close();
			return asIs;
		}
	}

	const cw = Math.max(1, Math.round(w * scale));
	const ch = Math.max(1, Math.round(h * scale));
	const canvas = document.createElement("canvas");
	canvas.width = cw;
	canvas.height = ch;
	const ctx = canvas.getContext("2d");
	if (!ctx) {
		if ("close" in src) (src as ImageBitmap).close();
		return readAsDataUrl(file);
	}
	ctx.drawImage(src, 0, 0, cw, ch);
	if ("close" in src) (src as ImageBitmap).close();
	try {
		return canvas.toDataURL("image/webp", 0.82);
	} catch {
		return readAsDataUrl(file);
	}
}
