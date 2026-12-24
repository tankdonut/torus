/**
 * torus tracker — the initiative-file grammar, parsed.
 *
 * One implementation of the grammar `skills/torus-initiative/SKILL.md`
 * documents: an H1 `# Initiative — <title>`, `Created:` and `Status:` header
 * lines, free prose, an `## Items` section of `- R<n>. <title> — <status>`
 * rows with two-space detail lines under each, a `## Now / Next / Later`
 * section with one row per lane, and an append-only `## Decision log`. The
 * initiative lint (`skills/torus-initiative/bin/initiative-lint.mjs`) prints
 * the violations;
 * the tracker reads the result and refuses on any violation.
 *
 * The parts cross-check each other: item ids are unique; an in-flight item
 * carries a Plan detail, a done item an Evidence detail, a deferred item a
 * Note detail, and a dropped item a Decision detail; a decision item (a
 * `Kind: decision` row) carries a `Type:` naming one of the four decision
 * types and never a Plan detail, and when done or dropped a Decision detail
 * naming the row it resolved into; every Depends reference resolves to an
 * item in the same file; every Decision reference resolves to a decision log
 * row; the three lanes together list each planned or in-flight item exactly
 * once and no item of any other status; a `## Not yet specified` section,
 * when present, is unique, holds no item rows, and keeps a `Status:`
 * `completed` map from declaring itself done; a decision item typed
 * `research` depends on the same file's grilling decision item, the one
 * where its findings are discussed.
 *
 * `parseRoadmap` never throws. A malformed file comes back as the best-effort
 * parse beside every rule the file breaks, in line order, the way the lint
 * has always reported them.
 *
 * Pure module: no imports, no I/O, no environment reads.
 */

export type RoadmapItemStatus = "planned" | "in-flight" | "done" | "deferred" | "dropped";

/** What kind of decision an item is, from its `Type:` line; the label vocabulary's `decision` group has one role per type. */
export type DecisionType = "research" | "prototype" | "grilling" | "task";

/** The one item kind the grammar knows: `decision` on a `Kind:` line marks a decision item. */
export type ItemKind = "decision";

export type LaneName = "Now" | "Next" | "Later";

export interface RoadmapViolation {
	/** 1-based line the rule broke on; a file-shaped problem (no title, a missing section) is reported on line 1. */
	line: number;
	message: string;
}

export interface RoadmapItem {
	/** The item row's `R<n>`. */
	id: string;
	title: string;
	status: RoadmapItemStatus;
	/**
	 * Item refs from the item's `Depends:` lines, each once in first-seen
	 * order. Only well-formed `R<n>` refs are listed; a malformed token is a
	 * violation instead.
	 */
	depends: string[];
	/**
	 * The first `Type:` line whose value names one of the four decision types.
	 * `Type:` is free prose in the grammar, so another value adds nothing here
	 * and breaks no rule.
	 */
	type?: DecisionType;
	/**
	 * Present only on an item whose `Kind:` line reads `decision`: a decision
	 * item, resolved by its type into a decision log row, never by a plan run.
	 */
	kind?: ItemKind;
	/** The text of the item's `Note:` lines joined by newlines; absent when the item carries none. */
	note?: string;
	/**
	 * The item's free prose: the indented lines under the item that no key
	 * claims (`Plan:`, `Evidence:`, `Depends:`, `Note:`, `Decision:`, `Type:`, `Kind:`),
	 * each trimmed and joined by newlines in file order. Empty when the item
	 * carries none; a blank line is never prose.
	 */
	prose: string;
}

export interface RoadmapLanes {
	Now: string[];
	Next: string[];
	Later: string[];
}

export interface Roadmap {
	/** The H1's text after `# Initiative — `, trimmed; empty when the first line is not that H1 (a violation). */
	title: string;
	/**
	 * The header block's free prose: the lines after the H1 and before the
	 * first `## ` heading, minus the `Created:` and `Status:` lines, without
	 * leading or trailing blank lines. Empty when the roadmap carries none.
	 */
	gist: string;
	/** Every item row that parsed, in file order; a row the grammar rejects is a violation and stays out. */
	items: RoadmapItem[];
	/** Every decision-log row that parsed, in file order; a row the grammar rejects is a violation and stays out. */
	decisions: RoadmapDecision[];
	/**
	 * The item refs of each lane's row, as written. A missing or duplicated
	 * lane row is a violation; a missing row leaves an empty list.
	 */
	lanes: RoadmapLanes;
}

/** One `## Decision log` row, as the row wrote it: the id is `D<n>`, the text follows `: `. */
export interface RoadmapDecision {
	id: string;
	date: string;
	text: string;
}

export interface ParsedRoadmap {
	result: Roadmap;
	/** Every rule the text breaks, in line order; empty for a file the initiative lint prints `ok` for. */
	violations: RoadmapViolation[];
}

const TITLE_PREFIX = "# Initiative — ";
const ROADMAP_STATUSES = ["active", "completed", "parked"];
const ITEM_STATUSES: readonly RoadmapItemStatus[] = [
	"planned",
	"in-flight",
	"done",
	"deferred",
	"dropped",
];
const OPEN_STATUSES = new Set<string>(["planned", "in-flight"]);
const REQUIRED_DETAIL: Readonly<Record<string, string>> = {
	"in-flight": "Plan",
	done: "Evidence",
	deferred: "Note",
	dropped: "Decision",
};
const DECISION_TYPES: readonly DecisionType[] = ["research", "prototype", "grilling", "task"];
const ITEM_KINDS: readonly ItemKind[] = ["decision"];
// A decision item's status-dependent detail: no Plan at any status, so
// in-flight needs nothing beyond its Type, and done resolves into a Decision.
const REQUIRED_DETAIL_OF_A_DECISION_ITEM: Readonly<Record<string, string>> = {
	done: "Decision",
	deferred: "Note",
	dropped: "Decision",
};
const NOT_YET_SPECIFIED = "Not yet specified";
const LANES: readonly LaneName[] = ["Now", "Next", "Later"];

const SECTION_HEADING = /^##\s+(.+?)\s*$/;
const ITEM_ROW_PREFIX = /^- R(\d+)\. (.+)$/;
const ITEM_ROW = new RegExp(`^- R(\\d+)\\. (.+) — (${ITEM_STATUSES.join("|")})$`);
const DETAIL_ROW = /^ {2}(Plan|Evidence|Depends|Note|Decision): (.*)$/;
const TYPE_ROW = /^ {2}Type: (.*)$/;
const KIND_ROW = /^ {2}Kind: (.*)$/;
// Indented with content; under an item, a line no key claims is free prose.
const INDENTED_ROW = /^[ \t]+\S/;
const DECISION_ROW = /^- D(\d+) \((\d{4}-\d{2}-\d{2})\): (.*)$/;
const DECISION_ROW_PREFIX = /^- D\d+ /;
const LANE_ROW = /^- (Now|Next|Later): (.*)$/;
const ITEM_REF = /^R\d+$/;
const DECISION_REF = /^D\d+$/;

interface SourceLine {
	text: string;
	/** 1-based. */
	line: number;
}

interface Section {
	title: string;
	headingLine: number;
	body: SourceLine[];
}

interface DetailEntry {
	value: string;
	line: number;
}

interface ScannedItem {
	id: string;
	title: string;
	status: RoadmapItemStatus;
	line: number;
	details: Map<string, DetailEntry[]>;
	type: DecisionType | undefined;
	kind: ItemKind | undefined;
	prose: string[];
}

type Report = (line: number, message: string) => void;

/** The text of capture group `index`, or an empty string for a group the pattern did not reach. */
function group(match: RegExpExecArray, index: number): string {
	return match[index] ?? "";
}

/**
 * Parse one initiative file. The result is the best-effort read of whatever
 * parsed; `violations` lists every rule the text breaks, so a caller that
 * needs a well-formed roadmap refuses when the list is not empty and never
 * has to inspect the result for damage.
 */
export function parseRoadmap(text: string): ParsedRoadmap {
	const violations: RoadmapViolation[] = [];
	const report: Report = (line, message) => {
		violations.push({ line, message });
	};
	if (text.trim() === "") {
		report(1, "file is empty");
		return {
			result: { title: "", gist: "", items: [], decisions: [], lanes: emptyLanes() },
			violations,
		};
	}
	const lines = text
		.replace(/^\uFEFF/, "")
		.replace(/\r\n?/g, "\n")
		.split("\n");
	const header = headerLines(lines);
	const firstLine = lines[0] ?? "";

	checkTitle(firstLine, report);
	checkHeaderBlock(header, report);

	const sections = parseSections(lines);
	const itemsSections = sections.filter((section) => section.title === "Items");
	const laneSections = sections.filter((section) => section.title === "Now / Next / Later");
	const laneSection = laneSections[0] ?? null;
	const logSections = sections.filter((section) => section.title === "Decision log");

	if (itemsSections.length === 0) report(1, 'missing "## Items" section');
	if (!laneSection) report(1, 'missing "## Now / Next / Later" section');
	if (logSections.length === 0) report(1, 'missing "## Decision log" section');
	for (const extra of laneSections.slice(1)) {
		report(extra.headingLine, 'duplicate "## Now / Next / Later" section');
	}

	const unspecifiedSections = sections.filter((section) => section.title === NOT_YET_SPECIFIED);
	for (const extra of unspecifiedSections.slice(1)) {
		report(extra.headingLine, `duplicate "## ${NOT_YET_SPECIFIED}" section`);
	}
	checkNotYetSpecified(unspecifiedSections, report);
	checkFogDone(header, unspecifiedSections, report);

	const { items, sawItemRow } = parseItems(itemsSections, report);
	const itemsSection = itemsSections[0];
	if (itemsSection && !sawItemRow) {
		report(itemsSection.headingLine, "Items section must contain at least one item row");
	}
	checkUniqueItemIds(items, report);
	checkRequiredDetails(items, report);
	checkDependsRefs(items, report);
	checkResearchBlocksGrilling(items, report);
	// The log is read before the references to it are checked, so a malformed
	// row is reported along with each reference that no longer resolves.
	// The log is read before the references to it are checked, so a malformed
	// row is reported along with each reference that no longer resolves, and
	// the same one pass hands the parsed rows to the result.
	const decisions = collectDecisions(logSections, report);
	checkDecisionRefs(items, decisions.ids, report);
	const lanes = checkLanes(laneSection, items, report);

	violations.sort((a, b) => a.line - b.line);
	return {
		result: {
			title: titleOf(firstLine),
			gist: gistOf(header),
			items: items.map(toRoadmapItem),
			decisions: decisions.rows,
			lanes,
		},
		violations,
	};
}

function emptyLanes(): RoadmapLanes {
	return { Now: [], Next: [], Later: [] };
}

function titleOf(firstLine: string): string {
	return firstLine.startsWith(TITLE_PREFIX) ? firstLine.slice(TITLE_PREFIX.length).trim() : "";
}

function gistOf(header: SourceLine[]): string {
	const prose = header
		.slice(1)
		.filter(({ text }) => !text.startsWith("Created:") && !text.startsWith("Status:"))
		.map(({ text }) => text);
	while (prose.length > 0 && prose[0]?.trim() === "") prose.shift();
	while (prose.length > 0 && prose.at(-1)?.trim() === "") prose.pop();
	return prose.join("\n");
}

function toRoadmapItem(item: ScannedItem): RoadmapItem {
	const out: RoadmapItem = {
		id: item.id,
		title: item.title,
		status: item.status,
		depends: dependsOf(item),
		prose: item.prose.join("\n"),
	};
	if (item.type !== undefined) out.type = item.type;
	if (item.kind !== undefined) out.kind = item.kind;
	const notes = (item.details.get("Note") ?? []).map((entry) => entry.value);
	if (notes.length > 0) out.note = notes.join("\n");
	return out;
}

function dependsOf(item: ScannedItem): string[] {
	const refs: string[] = [];
	for (const entry of item.details.get("Depends") ?? []) {
		for (const token of splitRefs(entry.value)) {
			if (ITEM_REF.test(token) && !refs.includes(token)) refs.push(token);
		}
	}
	return refs;
}

function checkTitle(firstLine: string, report: Report): void {
	if (!firstLine.startsWith(TITLE_PREFIX)) {
		report(1, `first line must be an H1 starting with "${TITLE_PREFIX.trim()}"`);
	}
}

// The header block is everything before the first "## " heading.
function headerLines(lines: string[]): SourceLine[] {
	const header: SourceLine[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (SECTION_HEADING.test(lines[i] ?? "")) break;
		header.push({ text: lines[i] ?? "", line: i + 1 });
	}
	return header;
}

function checkHeaderBlock(header: SourceLine[], report: Report): void {
	let sawCreated = false;
	let sawStatus = false;
	for (const { text, line } of header) {
		if (text.startsWith("Created:")) {
			sawCreated = true;
			const value = text.slice("Created:".length).trim();
			if (!isIsoDate(value)) report(line, `Created must be a yyyy-mm-dd date, got "${value}"`);
		}
		if (text.startsWith("Status:")) {
			sawStatus = true;
			const value = text.slice("Status:".length).trim();
			if (!ROADMAP_STATUSES.includes(value)) {
				report(line, `Status must be one of ${ROADMAP_STATUSES.join("|")}, got "${value}"`);
			}
		}
	}
	if (!sawCreated) report(1, 'header block must contain a "Created: <yyyy-mm-dd>" line');
	if (!sawStatus) report(1, 'header block must contain a "Status: active|completed|parked" line');
}

function isIsoDate(value: string): boolean {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (!match) return false;
	const year = Number(group(match, 1));
	const month = Number(group(match, 2));
	const day = Number(group(match, 3));
	if (month < 1 || month > 12 || day < 1) return false;
	const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
	const longest = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
	return day <= (longest[month - 1] ?? 0);
}

function parseSections(lines: string[]): Section[] {
	const sections: Section[] = [];
	let current: Section | null = null;
	for (let i = 0; i < lines.length; i++) {
		const text = lines[i] ?? "";
		const heading = SECTION_HEADING.exec(text);
		if (heading) {
			if (current) sections.push(current);
			current = { title: group(heading, 1), headingLine: i + 1, body: [] };
		} else if (current) {
			current.body.push({ text, line: i + 1 });
		}
	}
	if (current) sections.push(current);
	return sections;
}

function parseItems(itemsSections: Section[], report: Report) {
	const items: ScannedItem[] = [];
	let current: ScannedItem | null = null;
	let sawItemRow = false;
	for (const section of itemsSections) {
		for (const { text, line } of section.body) {
			const row = ITEM_ROW.exec(text);
			if (row) {
				current = {
					id: `R${group(row, 1)}`,
					title: group(row, 2),
					status: group(row, 3) as RoadmapItemStatus,
					line,
					details: new Map(),
					type: undefined,
					kind: undefined,
					prose: [],
				};
				items.push(current);
				sawItemRow = true;
				continue;
			}
			const prefix = ITEM_ROW_PREFIX.exec(text);
			if (prefix) {
				// Looks like an item but does not parse as one; its details
				// are left dangling on purpose, they belong to no item.
				report(line, describeItemRowProblem(group(prefix, 1), group(prefix, 2)));
				current = null;
				sawItemRow = true;
				continue;
			}
			const detail = DETAIL_ROW.exec(text);
			if (detail && current) {
				const entries = current.details.get(group(detail, 1)) ?? [];
				entries.push({ value: group(detail, 2), line });
				current.details.set(group(detail, 1), entries);
				continue;
			}
			const type = TYPE_ROW.exec(text);
			if (type) {
				if (current && current.type === undefined) {
					const value = group(type, 1).trim();
					if (isDecisionType(value)) current.type = value;
				}
				continue;
			}
			const kind = KIND_ROW.exec(text);
			if (kind) {
				const value = group(kind, 1).trim();
				if (!isItemKind(value)) {
					report(line, `Kind must be "${ITEM_KINDS.join("|")}", got "${value}"`);
				} else if (current && current.kind === undefined) {
					current.kind = value;
				}
				continue;
			}
			if (current && INDENTED_ROW.test(text)) current.prose.push(text.trim());
		}
	}
	return { items, sawItemRow };
}

function isDecisionType(value: string): value is DecisionType {
	return DECISION_TYPES.some((type) => type === value);
}

function isItemKind(value: string): value is ItemKind {
	return ITEM_KINDS.some((kind) => kind === value);
}

// The optional Not yet specified section holds prose only: a row shaped like
// an item belongs in Items, and the lint says so on that row's line.
function checkNotYetSpecified(unspecifiedSections: Section[], report: Report): void {
	for (const section of unspecifiedSections) {
		for (const { text, line } of section.body) {
			const row = ITEM_ROW_PREFIX.exec(text);
			if (row) {
				report(
					line,
					`Not yet specified holds no item rows: R${group(row, 1)} looks like an item; move it to Items or write it as prose`,
				);
			}
		}
	}
}

// Status completed closes the map, so its Not yet specified section must be
// gone or empty: unspecified work means the destination does not hold yet.
function checkFogDone(header: SourceLine[], unspecifiedSections: Section[], report: Report): void {
	const status = header.find(({ text }) => text.startsWith("Status:"));
	if (status === undefined) return;
	if (status.text.slice("Status:".length).trim() !== "completed") return;
	for (const section of unspecifiedSections) {
		if (section.body.some(({ text }) => text.trim() !== "")) {
			report(section.headingLine, "the map is not done while Not yet specified holds work");
			return;
		}
	}
}

// A research decision item settles a question whose findings are discussed in
// a grilling item, so the two must be wired together while the research is
// still open: either the research waits on the grilling, or the grilling waits
// on the research. A resolved item's answer already sits in the decision log,
// so only planned or in-flight research is checked.
function checkResearchBlocksGrilling(items: ScannedItem[], report: Report): void {
	const byId = new Map(items.map((item) => [item.id, item] as const));
	for (const item of items) {
		if (item.kind !== "decision" || item.type !== "research") continue;
		if (!OPEN_STATUSES.has(item.status)) continue;
		const dependsOnGrilling = (item.details.get("Depends") ?? [])
			.flatMap((entry) => splitRefs(entry.value))
			.some((ref) => byId.get(ref)?.type === "grilling");
		const blocksGrilling = items.some(
			(other) =>
				other.type === "grilling" &&
				(other.details.get("Depends") ?? []).some((entry) =>
					splitRefs(entry.value).includes(item.id),
				),
		);
		if (!dependsOnGrilling && !blocksGrilling) {
			report(
				item.line,
				"a research-type decision item always blocks the grilling item where its findings are discussed",
			);
		}
	}
}

function describeItemRowProblem(id: string, rest: string): string {
	const dash = rest.lastIndexOf(" — ");
	if (dash === -1) {
		return `item R${id} row must be "- R<n>. <title> — <status>"`;
	}
	const status = rest.slice(dash + 3);
	if (status === "") return `item R${id} has no status after the em dash`;
	return `item R${id} has invalid status "${status}" (expected ${ITEM_STATUSES.join("|")})`;
}

function checkUniqueItemIds(items: ScannedItem[], report: Report): void {
	const seen = new Set<string>();
	for (const item of items) {
		if (seen.has(item.id)) report(item.line, `duplicate item id ${item.id}`);
		else seen.add(item.id);
	}
}

function checkRequiredDetails(items: ScannedItem[], report: Report): void {
	for (const item of items) {
		const table = item.kind === "decision" ? REQUIRED_DETAIL_OF_A_DECISION_ITEM : REQUIRED_DETAIL;
		const key = table[item.status];
		if (key && !item.details.has(key)) {
			report(item.line, `${item.status} item ${item.id} missing ${key} detail`);
		}
		if (item.kind !== "decision") continue;
		if (item.type === undefined) {
			report(
				item.line,
				`decision item ${item.id} missing a Type naming ${DECISION_TYPES.join("|")}`,
			);
		}
		for (const entry of item.details.get("Plan") ?? []) {
			report(
				entry.line,
				`decision item ${item.id} carries a Plan detail; a decision item is resolved by its type, never planned`,
			);
		}
	}
}

function checkDependsRefs(items: ScannedItem[], report: Report): void {
	const ids = new Set(items.map((item) => item.id));
	for (const item of items) {
		for (const entry of item.details.get("Depends") ?? []) {
			if (entry.value.trim() === "") {
				report(entry.line, "Depends must list at least one item reference");
				continue;
			}
			for (const token of splitRefs(entry.value)) {
				if (!ITEM_REF.test(token)) report(entry.line, `Depends has invalid reference "${token}"`);
				else if (!ids.has(token)) report(entry.line, `Depends references unknown item ${token}`);
			}
		}
	}
}

function checkDecisionRefs(items: ScannedItem[], decisionIds: Set<string>, report: Report): void {
	for (const item of items) {
		for (const entry of item.details.get("Decision") ?? []) {
			if (entry.value.trim() === "") {
				report(entry.line, "Decision must list at least one decision reference");
				continue;
			}
			for (const token of splitRefs(entry.value)) {
				if (!DECISION_REF.test(token))
					report(entry.line, `Decision has invalid reference "${token}"`);
				else if (!decisionIds.has(token)) {
					report(entry.line, `Decision references unknown decision ${token}`);
				}
			}
		}
	}
}

/**
 * One pass over the `## Decision log` sections: the id set the reference
 * check needs, plus every row that parsed, for the result's decision map. A
 * row that matches the row shape keeps its place even when the lint flags
 * its date; a row the shape rejects is reported and stays out of both.
 */
function collectDecisions(
	logSections: Section[],
	report: Report,
): { ids: Set<string>; rows: RoadmapDecision[] } {
	const ids = new Set<string>();
	const rows: RoadmapDecision[] = [];
	for (const section of logSections) {
		for (const { text, line } of section.body) {
			const row = DECISION_ROW.exec(text);
			if (row) {
				const id = `D${group(row, 1)}`;
				if (!isIsoDate(group(row, 2))) {
					report(line, `decision ${id} date must be a yyyy-mm-dd date`);
				}
				ids.add(id);
				rows.push({ id, date: group(row, 2), text: group(row, 3) });
			} else if (DECISION_ROW_PREFIX.test(text)) {
				report(line, 'decision row must be "- D<n> (<yyyy-mm-dd>): <text>"');
			}
		}
	}
	return { ids, rows };
}

// Depends and Decision values are comma- or space-separated references.
function splitRefs(value: string): string[] {
	return value.split(/[\s,]+/).filter((token) => token !== "");
}

function checkLanes(
	laneSection: Section | null,
	items: ScannedItem[],
	report: Report,
): RoadmapLanes {
	const lanes = emptyLanes();
	if (!laneSection) return lanes;
	const byId = new Map(items.map((item) => [item.id, item] as const));
	const placed = new Map<string, LaneName>();
	const lanesSeen = new Map<string, number>();
	for (const { text, line } of laneSection.body) {
		const row = LANE_ROW.exec(text);
		if (!row) continue;
		const lane = group(row, 1) as LaneName;
		const value = group(row, 2);
		if (lanesSeen.has(lane)) {
			report(line, `duplicate "${lane}:" row in Now / Next / Later`);
			continue;
		}
		lanesSeen.set(lane, line);
		const refs = laneRefs(lane, value, line, report);
		lanes[lane] = refs;
		for (const ref of refs) {
			const item = byId.get(ref);
			if (!item) {
				report(line, `${lane} list references unknown item ${ref}`);
				continue;
			}
			if (!OPEN_STATUSES.has(item.status)) {
				report(line, `${lane} list references ${item.status} item ${ref}`);
				continue;
			}
			const firstLane = placed.get(ref);
			if (firstLane !== undefined) {
				report(
					line,
					`item ${ref} is already listed under ${firstLane}; listed again under ${lane}`,
				);
				continue;
			}
			placed.set(ref, lane);
		}
	}
	for (const lane of LANES) {
		if (!lanesSeen.has(lane)) {
			report(laneSection.headingLine, `Now / Next / Later must have a "${lane}:" row`);
		}
	}
	for (const item of items) {
		if (OPEN_STATUSES.has(item.status) && !placed.has(item.id)) {
			report(item.line, `item ${item.id} ${item.status} but absent from Now/Next/Later`);
		}
	}
	return lanes;
}

// A lane row holds the bare word none or comma-separated item references.
function laneRefs(lane: LaneName, value: string, line: number, report: Report): string[] {
	const trimmed = value.trim();
	if (trimmed === "none") return [];
	if (trimmed === "") {
		report(line, `${lane} list must be "none" or comma-separated item references`);
		return [];
	}
	const refs: string[] = [];
	for (const token of trimmed.split(",")) {
		const ref = token.trim();
		if (ITEM_REF.test(ref)) refs.push(ref);
		else report(line, `${lane} list has invalid item reference "${ref}"`);
	}
	return refs;
}
