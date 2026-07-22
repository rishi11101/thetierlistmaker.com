// @ts-check
import { defineConfig, fontProviders } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

import sitemap from '@astrojs/sitemap';

// https://astro.build/config
export default defineConfig({
  site: 'https://thetierlistmaker.com',

  // Self-hosted fonts via Astro's native Fonts API (Fontsource provider).
  // Astro downloads + serves the files from our origin, subsets them, and
  // generates metric-matched fallbacks to eliminate layout shift on swap.
  fonts: [
      {
          provider: fontProviders.fontsource(),
          name: 'Geist',
          cssVariable: '--font-geist',
          weights: ['100 900'], // variable font: full axis range
          styles: ['normal'], // Geist has no italic
          subsets: ['latin'],
          fallbacks: ['sans-serif'],
      },
      {
          provider: fontProviders.fontsource(),
          name: 'Geist Mono',
          cssVariable: '--font-geist-mono',
          weights: ['100 900'],
          styles: ['normal'],
          subsets: ['latin'],
          fallbacks: ['monospace'],
      },
	],

  vite: {
      plugins: [tailwindcss()],
      // Pre-bundle html-to-image so its lazy `import()` in the tier-list engine
      // always resolves with a stable hash. Without this, a dev dep re-optimization
      // (e.g. after add/removing a package) re-hashes the cached module and the
      // dynamic import fails with "Failed to fetch dynamically imported module".
      optimizeDeps: {
          include: ['html-to-image'],
      },
	},

  integrations: [
    sitemap({
      // Keep the error pages out. Both are noindex, and a sitemap is a list of
      // pages you WANT indexed — submitting a noindex URL just earns a
      // "Submitted URL marked noindex" warning in Search Console.
      // (404 isn't emitted as a route, but filter it too so the rule survives
      // any future change to how Astro handles it.)
      filter: (page) => !/\/(404|500)\/?$/.test(new URL(page).pathname),
      // changefreq and priority are deliberately omitted: Google has stated it
      // ignores both. lastmod is set from the build time, which is honest for a
      // static site — the pages genuinely are as fresh as the last deploy.
      serialize: (item) => ({ ...item, lastmod: new Date().toISOString() }),
    }),
  ],
});