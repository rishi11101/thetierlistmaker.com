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
	src?: string; // data URL for images
	text?: string; // for text items
	focal?: { x: number; y: number }; // smart-crop focal point, 0–100 (%)
	aspect?: number; // natural width / height, used to size the "No crop" tile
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
	{ id: "tier-f", label: "F", color: "#b98be6" },
];

// First-run demo items so the board is never empty above the fold.
export const DEMO_ITEMS: readonly Item[] = [
	{ id: "demo-1", kind: "text", text: "Add your images" },
	{ id: "demo-2", kind: "text", text: "Drag me →" },
	{ id: "demo-3", kind: "text", text: "Rename tiers" },
	{ id: "demo-4", kind: "text", text: "Recolor →" },
	{ id: "demo-5", kind: "text", text: "Export PNG" },
];

// Demo items for the text-only tool — concrete examples that show at a glance
// the board ranks *anything* you can name, not just images.
export const TEXT_DEMO_ITEMS: readonly Item[] = [
	{ id: "demo-1", kind: "text", text: "Pizza" },
	{ id: "demo-2", kind: "text", text: "Sushi" },
	{ id: "demo-3", kind: "text", text: "Burgers" },
	{ id: "demo-4", kind: "text", text: "Tacos" },
	{ id: "demo-5", kind: "text", text: "Ramen" },
];

/** Fresh default state (S–F tiers, demo items in the pool). */
export function buildDefaultState(demoItems: readonly Item[] = DEMO_ITEMS): State {
	const placement: Placement = { pool: demoItems.map((i) => i.id) };
	for (const t of DEFAULT_TIERS) placement[t.id] = [];
	const items: Record<string, Item> = {};
	for (const i of demoItems) items[i.id] = { ...i };
	return {
		title: DEFAULT_TITLE,
		tiers: DEFAULT_TIERS.map((t) => ({ ...t })),
		items,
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
