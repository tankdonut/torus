/**
 * torus — torus_ask.
 *
 * Structured questions for the model with a full-keyboard dialog: all
 * questions of a call render in one dialog with ←/→/click navigation
 * between them; options (digits, arrows/j/k), an always-present Custom…
 * free-text row, an always-present "Chat more about this" row, `n` notes
 * attached to the highlighted option, and optional per-option `preview`
 * panes (ASCII mockups, snippets, diagrams). Questions may set `multi` to
 * allow any subset of options (space/digits toggle, Enter commits the set);
 * non-TUI contexts fall back to plain select/input dialogs with the same
 * appended rows (multi questions degrade to the decide-yourself fallback) and
 * headless contexts get a decide-yourself fallback. Never offer your own "Other"/
 * "custom"/"discuss" options — the dialog appends them. Model-supplied strings
 * are sanitized on entry: single-line fields flatten control characters and
 * whitespace runs to one space; previews keep line breaks and tabs.
 */

import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installCursorBlink } from "../cursor-blink.ts";
import { gateExtension, type PlatformSupport } from "../platform.ts";
import { AskDialog, type AskDialogResult, CHAT_LABEL, CUSTOM_LABEL } from "./dialog.ts";

export const PLATFORM_SUPPORT: PlatformSupport = { platforms: ["linux", "darwin", "win32"] };

interface AskOption {
	label: string;
	description?: string;
	preview?: string;
}

interface AskQuestion {
	question: string;
	header: string;
	options: AskOption[];
	multi?: boolean;
}

interface QuestionOutcome {
	answer?: { header: string; text: string };
	chat?: { header: string; question: string };
	unanswered?: string;
}

const askTool = defineTool({
	name: "torus_ask",
	label: "Torus Ask",
	description:
		'Ask the user structured questions with labeled options (interactive select dialog). The dialog ALWAYS appends a free-text "Custom…" row and a "Chat more about this" row, so never include your own "Other"/"custom"/"discuss" options. Options may carry a short description and a monospace preview (ASCII mockup, code snippet, diagram) shown beside the list when highlighted — use previews to compare layouts or code side by side. Set `multi: true` on a question when any subset of the options may be picked (select-all-that-apply); the answer lists the chosen labels. If you recommend an option, put it first and suffix the label with "(Recommended)". Use for scope decisions, destructive-action confirmation, or missing critical information. In non-interactive contexts the tool returns the options so you can decide and note the choice.',
	parameters: Type.Object({
		questions: Type.Array(
			Type.Object({
				question: Type.String(),
				header: Type.String({ description: "Very short label (max 30 chars)" }),
				multi: Type.Optional(
					Type.Boolean({
						description:
							"Multi-select: any subset of options may be chosen; the answer lists the chosen labels",
					}),
				),
				options: Type.Array(
					Type.Object({
						label: Type.String(),
						description: Type.Optional(Type.String()),
						preview: Type.Optional(
							Type.String({
								description:
									"Monospace preview shown beside the options when highlighted: ASCII mockup, code snippet, or diagram",
							}),
						),
					}),
					{
						minItems: 2,
						maxItems: 6,
					},
				),
			}),
			{ minItems: 1, maxItems: 4 },
		),
	}),
	async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
		const questions = sanitizeQuestions(params.questions);
		const outcomes: QuestionOutcome[] = [];

		if (ctx.mode === "tui") {
			const result = await ctx.ui.custom<AskDialogResult>((tui, theme, _keybindings, done) => {
				// mode switches hand extensions a fresh TUI; dialogs re-patch it
				installCursorBlink(tui);
				return new AskDialog(tui, theme, done, { questions });
			});
			outcomes.push(...outcomesFromDialog(questions, result));
			return finish(outcomes);
		}

		for (const item of questions) {
			// ctx.ui.select picks one; multi questions have no non-TUI picker, so they
			// degrade to the decide-yourself fallback instead of a lossy single pick.
			if (item.multi || !ctx.hasUI) {
				outcomes.push({
					unanswered: unansweredText(
						item,
						item.options.map((o) => o.label),
					),
				});
				continue;
			}

			const labels = [...item.options.map((o) => o.label), CUSTOM_LABEL, CHAT_LABEL];
			const chosen = await ctx.ui.select(`${item.header} — ${item.question}`, labels);
			if (chosen === CHAT_LABEL) {
				outcomes.push({ chat: { header: item.header, question: item.question } });
			} else if (chosen === CUSTOM_LABEL) {
				const typed = (await ctx.ui.input(`${item.header} — custom answer`))?.trim();
				outcomes.push(
					typed
						? { answer: { header: item.header, text: `${typed} (custom)` } }
						: { unanswered: unansweredText(item, labels) },
				);
			} else if (chosen === undefined) {
				outcomes.push({
					unanswered: unansweredText(
						item,
						item.options.map((o) => o.label),
					),
				});
			} else {
				outcomes.push({ answer: { header: item.header, text: chosen } });
			}
		}

		return finish(outcomes);
	},
});

function finish(outcomes: QuestionOutcome[]) {
	const answers = outcomes.flatMap((o) => (o.answer ? [o.answer] : []));
	const chats = outcomes.flatMap((o) => (o.chat ? [o.chat] : []));
	const unanswered = outcomes.flatMap((o) => (o.unanswered ? [o.unanswered] : []));

	if (chats.length > 0) {
		const lines = [
			"user chose to discuss before answering — do NOT treat this as approval or a decision:",
			...chats.map((c) => `- ${c.header}: ${c.question}`),
			"",
			"Converse with the user in plain chat about the open questions, then re-call torus_ask once the direction is settled.",
			...(answers.length > 0
				? ["", "already answered:", ...answers.map((a) => `- ${a.header}: ${a.text}`)]
				: []),
		];
		return {
			content: [{ type: "text" as const, text: lines.join("\n") }],
			details: { mode: "chat" as const },
		};
	}

	if (answers.length > 0 && unanswered.length === 0) {
		return {
			content: [
				{ type: "text" as const, text: answers.map((a) => `${a.header}: ${a.text}`).join("\n") },
			],
			details: { mode: "interactive" as const },
		};
	}

	const lines = [
		...(answers.length > 0
			? [`answered: ${answers.map((a) => `${a.header}: ${a.text}`).join("; ")}`]
			: []),
		...(unanswered.length > 0
			? [
					"not answered (no interactive UI or cancelled) — decide yourself per your judgment rules and note the choice:",
					...unanswered.map((u) => `- ${u}`),
				]
			: []),
	];
	return {
		content: [{ type: "text" as const, text: lines.join("\n") }],
		details: { mode: "fallback" as const },
	};
}

function outcomesFromDialog(items: AskQuestion[], result: AskDialogResult): QuestionOutcome[] {
	const unanswered = (item: AskQuestion) =>
		unansweredText(
			item,
			item.options.map((o) => o.label),
		);
	if (result === undefined) return items.map((item) => ({ unanswered: unanswered(item) }));
	return items.map((item, i) => {
		const answer = result.answers[i];
		if (answer) return { answer: { header: item.header, text: answer.text } };
		if (result.kind === "chat" && i === result.index) {
			return { chat: { header: item.header, question: item.question } };
		}
		return { unanswered: unanswered(item) };
	});
}

/**
 * Single-line dialog fields (header, label, description, question) render on one
 * row, so control characters and whitespace runs a model may emit (stray \r
 * between words is the observed failure) are flattened to single spaces.
 */
function sanitizeSingleLine(value: string): string {
	return value
		.replace(/[\p{C}\p{Z}]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
}

/** Previews are multi-line monospace panes: keep line breaks, drop other controls. */
function sanitizePreview(value: string): string {
	return value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
}

function sanitizeQuestions(questions: AskQuestion[]): AskQuestion[] {
	return questions.map((item) => ({
		...item,
		question: sanitizeSingleLine(item.question),
		header: sanitizeSingleLine(item.header),
		options: item.options.map((option) => ({
			...option,
			label: sanitizeSingleLine(option.label),
			...(option.description === undefined
				? {}
				: { description: sanitizeSingleLine(option.description) }),
			...(option.preview === undefined ? {} : { preview: sanitizePreview(option.preview) }),
		})),
	}));
}

function unansweredText(item: AskQuestion, labels: string[]): string {
	const options = item.multi
		? `pick any subset of: ${labels.join(" | ")}`
		: `options: ${labels.join(" | ")}`;
	return `${item.header}: ${item.question}\n  ${options}`;
}

export function registerAsk(pi: ExtensionAPI): void {
	pi.registerTool(askTool);
}

export default function askExtension(pi: ExtensionAPI): void {
	if (!gateExtension("ask", PLATFORM_SUPPORT)) return;
	registerAsk(pi);
}
