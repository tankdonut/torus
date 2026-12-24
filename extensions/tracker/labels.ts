/**
 * torus tracker — the label vocabulary and its config-driven resolution.
 *
 * A published plan marks its issues with three labels: `torus:spec` on the
 * parent issue, `torus:ticket` on each wave task, and `torus:gap` on an issue
 * closed with a gap. LABEL_VOCABULARY is the default names plus the colors and
 * descriptions a backend creates the labels with; `tracker.labels` in the user
 * or project config renames them one group at a time. Pure module: no I/O,
 * and every diagnostic goes through the caller's `warn` sink.
 */

export interface LabelEntry {
	/**
	 * Group an override belongs to: `kind` labels say what an issue is,
	 * `execution` labels say what became of it, `state` labels where it sits
	 * in triage, `category` labels what sort of work it is, and `decision`
	 * labels an initiative projection and its type.
	 */
	group: "kind" | "execution" | "state" | "category" | "decision";
	/** Role inside the group. Roles are unique across groups, so they double as flat keys. */
	role:
		| "spec"
		| "ticket"
		| "gap"
		| "needs-triage"
		| "needs-info"
		| "ready-for-agent"
		| "ready-for-human"
		| "wontfix"
		| "bug"
		| "enhancement"
		| "decision"
		| "research"
		| "prototype"
		| "grilling"
		| "task";
	/** Label name on the tracker. */
	label: string;
	/** Six-digit hex color without `#`, the shape `gh label create --color` takes. */
	color: string;
	/** One-line description, the shape `gh label create --description` takes. */
	description: string;
}

export const LABEL_VOCABULARY: readonly LabelEntry[] = [
	{
		group: "kind",
		role: "spec",
		label: "torus:spec",
		color: "5319E7",
		description: "A torus plan published as the parent issue",
	},
	{
		group: "kind",
		role: "ticket",
		label: "torus:ticket",
		color: "0075CA",
		description: "One wave task of a published plan",
	},
	{
		group: "execution",
		role: "gap",
		label: "torus:gap",
		color: "E99695",
		description:
			"Closed with a gap: a human decides; never on the frontier; does not block dependents",
	},
	{
		group: "state",
		role: "needs-triage",
		label: "needs-triage",
		color: "D876E3",
		description: "A new issue a maintainer has yet to triage",
	},
	{
		group: "state",
		role: "needs-info",
		label: "needs-info",
		color: "D876E3",
		description: "Waiting on the reporter for more information",
	},
	{
		group: "state",
		role: "ready-for-agent",
		label: "ready-for-agent",
		color: "D876E3",
		description: "Fully specified, ready for an agent to pick up",
	},
	{
		group: "state",
		role: "ready-for-human",
		label: "ready-for-human",
		color: "D876E3",
		description: "Ready for a human to implement",
	},
	{
		group: "state",
		role: "wontfix",
		label: "wontfix",
		color: "D876E3",
		description: "Will not be actioned",
	},
	{
		group: "category",
		role: "bug",
		label: "bug",
		color: "FBCA04",
		description: "Something is broken or behaves wrongly",
	},
	{
		group: "category",
		role: "enhancement",
		label: "enhancement",
		color: "FBCA04",
		description: "A new feature or an improvement",
	},
	{
		group: "decision",
		role: "decision",
		label: "torus:decision",
		color: "5319E7",
		description: "A decision ticket projected from an initiative",
	},
	{
		group: "decision",
		role: "research",
		label: "torus:decision/research",
		color: "CCCCCC",
		description: "Decision type: a research spike",
	},
	{
		group: "decision",
		role: "prototype",
		label: "torus:decision/prototype",
		color: "CCCCCC",
		description: "Decision type: a throwaway prototype",
	},
	{
		group: "decision",
		role: "grilling",
		label: "torus:decision/grilling",
		color: "CCCCCC",
		description: "Decision type: a grilling interview that fleshed out a request",
	},
	{
		group: "decision",
		role: "task",
		label: "torus:decision/task",
		color: "CCCCCC",
		description: "Decision type: a task carved out of a decision",
	},
];

/** Roles of each group, in vocabulary order. */
const GROUP_ROLES = {
	kind: ["spec", "ticket"],
	execution: ["gap"],
	state: ["needs-triage", "needs-info", "ready-for-agent", "ready-for-human", "wontfix"],
	category: ["bug", "enhancement"],
	decision: ["decision", "research", "prototype", "grilling", "task"],
} as const;

/**
 * Groups whose override may name a subset of the roles: the roles it leaves
 * out keep their defaults. A kind or execution override must name every role
 * of the group, since a plan marks its issues with all of them at once.
 */
const PARTIAL_GROUPS: readonly Group[] = ["state", "category", "decision"];

type Group = keyof typeof GROUP_ROLES;
type Role = LabelEntry["role"];
/** Dotted path of a role for warnings: `kind.spec`, `execution.gap`. */
type RolePath = { [G in Group]: `${G}.${(typeof GROUP_ROLES)[G][number]}` }[Group];
type Origin = "user" | "project";

/** The groups in vocabulary order (`kind` before `execution`). */
const GROUPS: readonly Group[] = [...new Set(LABEL_VOCABULARY.map((entry) => entry.group))];

/** The resolved label names, by group. */
export interface ResolvedLabels {
	kind: { spec: string; ticket: string };
	execution: { gap: string };
	state: {
		"needs-triage": string;
		"needs-info": string;
		"ready-for-agent": string;
		"ready-for-human": string;
		wontfix: string;
	};
	category: { bug: string; enhancement: string };
	decision: {
		decision: string;
		research: string;
		prototype: string;
		grilling: string;
		task: string;
	};
}

export interface ResolveLabelsInput {
	/** User config (`config.json` under the torus home), already loaded. */
	user?: Record<string, unknown>;
	/** Project config (`.torus/config.json`, already allowlist-filtered), already loaded. */
	project?: Record<string, unknown>;
	/** Where fallback warnings go; called once per group that falls back. */
	warn: (message: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function entryFor(role: Role): LabelEntry {
	const entry = LABEL_VOCABULARY.find((candidate) => candidate.role === role);
	if (entry === undefined) throw new Error(`tracker label vocabulary lacks the "${role}" role`);
	return entry;
}

function pathOf(role: Role): RolePath {
	const entry = entryFor(role);
	return `${entry.group}.${entry.role}` as RolePath;
}

function defaultsOf(group: Group): string {
	return GROUP_ROLES[group].map((role) => entryFor(role).label).join(", ");
}

function defaultNames(): Record<Role, string> {
	return {
		spec: entryFor("spec").label,
		ticket: entryFor("ticket").label,
		gap: entryFor("gap").label,
		"needs-triage": entryFor("needs-triage").label,
		"needs-info": entryFor("needs-info").label,
		"ready-for-agent": entryFor("ready-for-agent").label,
		"ready-for-human": entryFor("ready-for-human").label,
		wontfix: entryFor("wontfix").label,
		bug: entryFor("bug").label,
		enhancement: entryFor("enhancement").label,
		decision: entryFor("decision").label,
		research: entryFor("research").label,
		prototype: entryFor("prototype").label,
		grilling: entryFor("grilling").label,
		task: entryFor("task").label,
	};
}

/** `config.tracker.labels`: the override groups of one tier, or empty when absent or not an object. */
function overrideGroups(config: Record<string, unknown> | undefined): Record<string, unknown> {
	if (config === undefined) return {};
	const tracker = config["tracker"];
	if (!isPlainObject(tracker)) return {};
	const labels = tracker["labels"];
	return isPlainObject(labels) ? labels : {};
}

/**
 * Write one group's override into `names`. Every role the override names must
 * carry a non-empty string that does not start with `-` (gh would read that
 * as a flag), or the group is rejected whole (nothing is written) and the
 * first offending role comes back as text for the warning. A partial-group
 * override may leave roles out; the roles it leaves out keep their defaults.
 * A kind or execution override must name every role of the group, and the
 * problems it names are quoted, while a partial group's problems carry the
 * dotted role path (`state.needs-triage`).
 */
function applyGroup(
	names: Record<Role, string>,
	group: Group,
	override: unknown,
): string | undefined {
	if (!isPlainObject(override)) return `not an object (${JSON.stringify(override)})`;
	const partial = PARTIAL_GROUPS.includes(group);
	const problemFor = (role: Role, text: string) =>
		partial ? `${group}.${role} ${text}` : `"${role}" ${text}`;
	const values = new Map<Role, string>();
	for (const role of GROUP_ROLES[group]) {
		const value = override[role];
		if (value === undefined && partial) continue;
		if (typeof value === "string" && value.startsWith("-")) {
			return problemFor(role, `is ${JSON.stringify(value)}, which gh would read as a flag`);
		}
		if (typeof value !== "string" || value === "") {
			return problemFor(role, value === undefined ? "is missing" : `is ${JSON.stringify(value)}`);
		}
		values.set(role, value);
	}
	for (const [role, value] of values) names[role] = value;
	return undefined;
}

/**
 * One warning clause per name carried by more than one role, naming the
 * roles in vocabulary order and the config tier behind each overridden one.
 */
function sharedNameClauses(names: Record<Role, string>, overridden: Map<Group, Origin>): string[] {
	const byName = new Map<string, string[]>();
	for (const entry of LABEL_VOCABULARY) {
		const path = pathOf(entry.role);
		const origin = overridden.get(entry.group);
		const clause = origin === undefined ? path : `${path} (${origin} config)`;
		const users = byName.get(names[entry.role]);
		if (users === undefined) byName.set(names[entry.role], [clause]);
		else users.push(clause);
	}
	return [...byName]
		.filter(([, users]) => users.length > 1)
		.map(([name, users]) => `"${name}" names ${list(users)}`);
}

/** `["a"]` becomes `a`, `["a", "b"]` becomes `a and b`, three or more join with serial commas. */
function list(items: readonly string[]): string {
	const last = items.at(-1);
	if (last === undefined) return "";
	const head = items.slice(0, -1);
	if (head.length === 0) return last;
	if (head.length === 1) return `${head[0] ?? ""} and ${last}`;
	return `${head.join(", ")}, and ${last}`;
}

/**
 * Resolve the label names. Each group resolves on its own: a group present
 * in the user's `tracker.labels` wins whole, else the project's, else the
 * defaults. A state, category, or decision override may name a subset of its
 * roles and the rest keep their defaults; a kind or execution override must
 * be complete. A group whose override carries an empty, non-string, or
 * leading-dash name falls back to the defaults with one warning. A name used
 * by two roles would make the issues carrying it indistinguishable, so every
 * group still on override names falls back to the defaults, one warning per
 * group, which leaves the final names distinct.
 */
export function resolveLabels(input: ResolveLabelsInput): ResolvedLabels {
	const names = defaultNames();
	const tiers = [
		["user", overrideGroups(input.user)],
		["project", overrideGroups(input.project)],
	] as const;
	const overridden = new Map<Group, Origin>();
	for (const group of GROUPS) {
		const tier = tiers.find(([, groups]) => Object.hasOwn(groups, group));
		if (tier === undefined) continue;
		const [origin, groups] = tier;
		const problem = applyGroup(names, group, groups[group]);
		if (problem !== undefined) {
			input.warn(
				`tracker labels: ${origin} config "${group}" labels: ${problem}; using the default ${group} labels (${defaultsOf(group)})`,
			);
			continue;
		}
		overridden.set(group, origin);
	}
	const clashes = sharedNameClauses(names, overridden);
	if (clashes.length > 0) {
		for (const group of overridden.keys()) {
			for (const role of GROUP_ROLES[group]) names[role] = entryFor(role).label;
			input.warn(
				`tracker labels: ${clashes.join("; ")}; using the default ${group} labels (${defaultsOf(group)})`,
			);
		}
	}
	return {
		kind: { spec: names.spec, ticket: names.ticket },
		execution: { gap: names.gap },
		state: {
			"needs-triage": names["needs-triage"],
			"needs-info": names["needs-info"],
			"ready-for-agent": names["ready-for-agent"],
			"ready-for-human": names["ready-for-human"],
			wontfix: names.wontfix,
		},
		category: { bug: names.bug, enhancement: names.enhancement },
		decision: {
			decision: names.decision,
			research: names.research,
			prototype: names.prototype,
			grilling: names.grilling,
			task: names.task,
		},
	};
}
