/* Shared tier-list defaults + types.
 * Imported by BOTH the Astro component (to server-render the default board at
 * build time) and the client engine (to seed its initial state). Because both
 * sides read the same constants — with stable ids — the server-rendered DOM and
 * the JS state match exactly, so the client can adopt the existing DOM on first
 * load with zero layout shift.
 */

export type Kind = "image" | "text";

export interface Item {
	id: string;
	kind: Kind;
	// A directly usable image URL — a catalog path ("/img/…") or a remote search
	// thumbnail. Short, so it rides along in the saved board. UPLOADS DO NOT USE
	// THIS: their bytes live in IndexedDB (see `stored` below), because a few
	// base64 photos would blow the ~5MB localStorage budget on their own.
	src?: string;
	// The image bytes for this item are in IndexedDB, keyed by its id.
	stored?: true;
	text?: string; // text items: the label. image items: the source name (search
	// result title), used for alt text and as the fallback if the image 404s.
	focal?: { x: number; y: number }; // smart-crop focal point, 0–100 (%)
	aspect?: number; // natural width / height, used to size the "No crop" tile
	metaV?: number; // version of the focal/aspect measurement (see META_VERSION)
}

export interface Tier {
	id: string;
	label: string;
	color: string;
}

export interface Placement {
	[zoneId: string]: string[]; // zoneId -> ordered itemIds. "pool" is the tray.
}

export interface State {
	title: string;
	tiers: Tier[];
	items: Record<string, Item>;
	placement: Placement;
}

export const DEFAULT_TITLE = "My Tier List";

export const DEFAULT_TIERS: readonly Tier[] = [
	{ id: "tier-s", label: "S", color: "#ff7a7a" },
	{ id: "tier-a", label: "A", color: "#ffb066" },
	{ id: "tier-b", label: "B", color: "#ffde68" },
	{ id: "tier-c", label: "C", color: "#9be17f" },
	{ id: "tier-d", label: "D", color: "#6cc4f5" },
];

/** Fresh default state: the S–D tiers and an empty pool. Both tools start blank —
 *  the pool shows its "add items" placeholder until the user adds something. */
export function buildDefaultState(): State {
	const placement: Placement = { pool: [] };
	for (const t of DEFAULT_TIERS) placement[t.id] = [];
	return {
		title: DEFAULT_TITLE,
		tiers: DEFAULT_TIERS.map((t) => ({ ...t })),
		items: {},
		placement,
	};
}

/** Accessible label color (dark ink on light tiers, white on dark tiers). */
export function pickTextColor(bg: string): string {
	const c = bg.replace("#", "");
	if (c.length !== 6) return "#171717";
	const r = parseInt(c.slice(0, 2), 16);
	const g = parseInt(c.slice(2, 4), 16);
	const b = parseInt(c.slice(4, 6), 16);
	const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
	return lum > 0.62 ? "#171717" : "#ffffff";
}
