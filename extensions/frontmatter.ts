/**
 * torus — shared YAML-ish frontmatter parsing.
 *
 * Agent files (roster), memory entries, persona prompts, and team role
 * prompts all carry the same `--- ... ---` header. One regex, one parser.
 *
 * Two parse modes share the same regex: `parseFrontmatter` silently
 * overwrites repeated keys (last value wins), while `parseFrontmatterStrict`
 * keeps the first value and reports every repeated key to the caller so
 * header-driven formats can reject them.
 */

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export interface Frontmatter {
	fields: Map<string, string>;
	body: string;
}

export function parseFrontmatter(raw: string): Frontmatter | null {
	const match = FRONTMATTER_RE.exec(raw);
	if (!match?.[1]) return null;
	const fields = new Map<string, string>();
	for (const line of match[1].split("\n")) {
		const colon = line.indexOf(":");
		if (colon > 0) fields.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
	}
	return { fields, body: raw.slice(match[0].length) };
}

export interface FrontmatterStrict {
	fields: Map<string, string>;
	/** Keys that appear more than once in the header, first-seen order. */
	duplicateKeys: string[];
	body: string;
}

/** Strict parse: repeated keys keep their first value and are collected in `duplicateKeys` instead of overwriting. */
export function parseFrontmatterStrict(raw: string): FrontmatterStrict | null {
	const match = FRONTMATTER_RE.exec(raw);
	if (!match?.[1]) return null;
	const fields = new Map<string, string>();
	const duplicateKeys: string[] = [];
	for (const line of match[1].split("\n")) {
		const colon = line.indexOf(":");
		if (colon > 0) {
			const key = line.slice(0, colon).trim();
			if (fields.has(key)) {
				if (!duplicateKeys.includes(key)) duplicateKeys.push(key);
			} else {
				fields.set(key, line.slice(colon + 1).trim());
			}
		}
	}
	return { fields, duplicateKeys, body: raw.slice(match[0].length) };
}

export function stripFrontmatter(raw: string): string {
	const match = FRONTMATTER_RE.exec(raw);
	return match ? raw.slice(match[0].length) : raw;
}
