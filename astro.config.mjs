// @ts-check
import { defineConfig, fontProviders } from 'astro/config';
import tailwindcss from '@tailwindcss/vite';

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
});
