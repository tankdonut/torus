import { createRequire } from "node:module";
import { unified } from "@astrojs/markdown-remark";
import sitemap from "@astrojs/sitemap";
import { defineConfig } from "astro/config";
import rehypeSlug from "rehype-slug";
import { rehypeCodeCopy } from "./src/lib/code-copy.mjs";
import { rehypeRewriteDocLinks } from "./src/lib/md-links.mjs";

// The root workspace hoists cookie@0.7.x for express while astro needs its own
// cookie@2. Resolving the alias from astro's own install makes the prerender
// bundle inline the correct copy instead of grabbing the hoisted one at runtime.
const astroRequire = createRequire(new URL("../node_modules/astro/package.json", import.meta.url));

const siteBase = "/torus";

export default defineConfig({
	site: "https://tankdonut.github.io",
	base: siteBase,
	output: "static",
	integrations: [sitemap()],
	// The 2026-12 docs restructure moved every rendered page under a category
	// directory; these meta-refresh pages keep the old flat URLs alive. Astro
	// does not prepend the base to redirect destinations, so each carries it.
	redirects: Object.fromEntries(
		Object.entries({
			"getting-started": "guides/getting-started",
			"pi-packages": "guides/pi-packages",
			updating: "guides/updating",
			troubleshooting: "guides/troubleshooting",
			instructions: "guides/instructions",
			"skills-guide": "guides/skills-guide",
			extensions: "reference/extensions",
			configuration: "reference/configuration",
			"writing-agents": "reference/writing-agents",
			serve: "reference/serve",
			skills: "reference/skills",
			container: "deploy/container",
			kubernetes: "deploy/kubernetes",
			efficiency: "bench/efficiency",
		}).map(([from, to]) => [`/docs/${from}`, `${siteBase}/docs/${to}`]),
	),
	markdown: {
		// Dual shiki themes: the dark palette is the inline default (the site
		// defaults dark, so fences need no override there) and light ships as
		// --shiki-light vars that global.css swaps in under a pinned light theme.
		shikiConfig: {
			themes: {
				light: "github-light",
				dark: "github-dark",
			},
			defaultColor: "dark",
		},
		// Astro 7's default satteri processor cannot run function-form rehype
		// plugins (its visitor API is incompatible with rehype-slug), so the site
		// pins the classic unified pipeline from @astrojs/markdown-remark.
		processor: unified({
			rehypePlugins: [
				rehypeSlug,
				[rehypeRewriteDocLinks, { siteBase, repoRoot: new URL("../", import.meta.url) }],
				// Copy buttons on every markdown fence (the landing's CodeBlock owns
				// its own); runs last so it wraps the fully rewritten fence.
				rehypeCodeCopy,
			],
		}),
	},
	vite: {
		resolve: {
			alias: {
				cookie: astroRequire.resolve("cookie"),
			},
		},
	},
});
