/* robots.txt — generated at build time rather than kept as a static file in
 * public/, so the sitemap URL is derived from `site` in astro.config.mjs. That
 * makes it the same single source of truth already behind the canonical tags and
 * the sitemap itself, and means changing the domain can't leave a stale absolute
 * URL behind here.
 *
 * Deliberately NOT disallowing /404 or /500: blocking a URL in robots.txt stops
 * crawlers fetching it, which stops them ever seeing its `noindex` tag — a
 * blocked page can still end up indexed from external links, with no way for us
 * to say "don't". The pages are excluded from the sitemap and carry noindex,
 * which is the combination that actually works.
 */
import type { APIRoute } from "astro";

const body = (sitemap: URL) =>
	`User-agent: *
Allow: /

Sitemap: ${sitemap.href}
`;

export const GET: APIRoute = ({ site }) => {
	// `site` is set in astro.config.mjs; fall back so a misconfigured build still
	// emits a valid file rather than throwing.
	const base = site ?? new URL("https://thetierlistmaker.com");
	return new Response(body(new URL("sitemap-index.xml", base)), {
		headers: { "Content-Type": "text/plain; charset=utf-8" },
	});
};
