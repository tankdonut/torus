import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";

// The docs render in place from the repo root: no copies under site/src. The
// allowlist is exact files, so maintainer docs (agents.md, style.md,
// release-workflow.md, smoke-checklist.md) and README/AGENTS/CONTRIBUTING stay
// unrendered. Ids are the repo-relative paths, which is what the link rewriter
// and the "View source" links key off.
const docs = defineCollection({
	loader: glob({
		base: new URL("../../", import.meta.url),
		pattern: [
			"docs/guides/getting-started.md",
			"docs/reference/extensions.md",
			"docs/reference/configuration.md",
			"docs/reference/writing-agents.md",
			"docs/reference/serve.md",
			"docs/deploy/container.md",
			"docs/deploy/kubernetes.md",
			"docs/guides/pi-packages.md",
			"docs/guides/updating.md",
			"docs/guides/troubleshooting.md",
			"docs/bench/efficiency.md",
			"docs/guides/instructions.md",
			"docs/reference/skills.md",
			"docs/guides/skills-guide.md",
			"SECURITY.md",
			"CHANGELOG.md",
		],
		generateId: ({ entry }) => entry,
	}),
});

export const collections = { docs };
