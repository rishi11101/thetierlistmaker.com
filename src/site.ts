/* Site-wide constants used by the About / Contact / Privacy / Terms pages.
 *
 * Kept in one place so the contact address and the "last updated" date only
 * ever need changing here, rather than in four separate documents.
 */

/** Where contact, copyright and takedown mail should go.
 *  CHANGE ME: this mailbox needs to exist before the pages go live. */
export const SITE_EMAIL = "contact@thetierlistmaker.com";

/** Shown on the Privacy Policy and Terms pages. Bump when either changes. */
export const LEGAL_UPDATED = "25 July 2026";

/** Every tool on the site — the single source of truth for the header nav, the
 *  footer nav and the "try one of these instead" list on the error pages. Adding
 *  a tool here wires it into all three. Labels double as SEO anchor text, so
 *  keep them descriptive ("Anime tier list", not "Anime"). */
export const TOOLS = [
	{ href: "/", label: "Tier list maker" },
	{ href: "/text-tier-list/", label: "Text tier list" },
	{ href: "/anime-tier-list-maker/", label: "Anime tier list" },
	{ href: "/pokemon-tier-list-maker/", label: "Pokémon tier list" },
];
