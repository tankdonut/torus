# torus serve

`torus serve` boots an authenticated HTTP server over the delegation core (`extensions/serve/index.ts`): every `POST /run` is a session-free `runDelegation()` call with `parentSession: null` (the same production path memory reflect/dream and team respawn use), so runs land in the shared registry (record + run beacon) and are fleet-visible like any other delegation. Each run carries a unique `srv-` handle for correlation. The server is the process, never a pi manifest extension, and never starts implicitly: only the `torus serve` launcher subcommand calls `startServe()`.

## Setup

The `serve` section of the unified config (`~/.torus/config.json`, read-with-fallback to defaults) holds the server config:

```json
{
 "serve": {
  "port": 4747,
  "bind": "127.0.0.1",
  "tokenPath": "optional/explicit/auth.json",
  "triggers": []
 }
}
```

Defaults shown; every field is optional (including `serve` itself: no section, defaults all). `EADDRINUSE` fails startup with a clean error naming the port and the serve section override. `tokenPath` names the auth-token file to mint or read (default `~/.torus/serve/auth.json`); the token itself is minted runtime state, never a config value.

Run it:

```sh
torus serve
```

Auth is a bearer token in `~/.torus/serve/auth.json` (`{token, createdAt}`, mode 0600). First start mints 32 random bytes (hex) and prints `serve token: <token>` exactly once to stdout; subsequent starts read silently. Every `/run` and `/runs` request requires `Authorization: Bearer <token>`, compared constant-time; anything missing or wrong is 401 JSON. Only `GET /health` is unauthenticated.

Routes:

| Route | Auth | Behavior |
| --- | --- | --- |
| `GET /health` | none | `{ok: true, version}` |
| `POST /run` | bearer | `{agent, task, model?, cwd?, wait?}`: default responds `{delegationId}` immediately; `wait: true` awaits the outcome (10-min cap → 504) |
| `GET /runs` | bearer | delegation list from the shared registry |
| `POST /hook/<slug>` | per-trigger secret (`X-Torus-Secret`) | webhook fire; see [Webhooks](#webhooks) |

Agent/model validation is roster's own pre-flight: an unknown agent or invalid model returns 400 naming the reason and spawns nothing.

Trust boundary: delegations inherit the serve process environment (provider credentials included), so the bearer token is the entire boundary; anyone holding it can spend the account's models. Bind stays loopback by default. `TORUS_SERVE=0` is a kill switch: startup refuses, the launcher exits 1.

## Scheduled triggers

`triggers` in the config's `serve` section schedules time-based delegations: no cron syntax, only an interval in minutes:

```json
{
 "serve": {
  "triggers": [
   {
    "name": "nightly-status",
    "everyMinutes": 720,
    "agent": "builder",
    "task": "Summarize the fleet's runs from the last 12 hours.",
    "model": "primary"
   }
  ]
 }
}
```

Fields: `name` (unique slug: lowercase letters, digits, hyphens), `everyMinutes` (integer ≥ 5), `agent` (must be a delegatable roster agent), `task` (non-empty), `model` (optional; roster chain shorthand or exact model id).

Caps and validation, enforced at startup:

- at most 8 triggers in the serve section;
- an entry that is invalid in any way (bad name, non-integer or too-short interval, unknown agent, empty task, wrong-typed model, duplicate name) refuses startup with an error naming the trigger and the field. Fail loud, fix the file. A missing or empty `triggers` array is fine and schedules nothing.

Behavior:

- each trigger runs one unref'd `setInterval` at its own cadence: no global timer, no catch-up stampede on boot;
- a firing goes through the same path as `POST /run`: roster pre-flight (unknown agent → refused, no spawn), `srv-` handle tagging, registry record, fleet visibility;
- a tick skips while that trigger's previous run is still active; the skip is per-trigger, so a slow `nightly-status` never starves `hourly-build`;
- `lastFired` per trigger persists to `~/.torus/serve/triggers-state.json` (atomic write) after every fire attempt, so restarting the server inside the interval does not re-fire, and a trigger whose persisted timestamp is already past the interval fires on the next tick after restart;
- all intervals clear on server shutdown (SIGINT/SIGTERM); in-flight runs finish on their own.

## Webhooks

Any trigger can also be fired over HTTP: add a `webhook` block and the trigger gains a secret-authenticated `POST` endpoint whose JSON body is rendered into the task.

```json
{
 "serve": {
  "triggers": [
   {
    "name": "issue-hook",
    "everyMinutes": 720,
    "agent": "builder",
    "task": "Triage issue {{payload.issue}} titled {{payload.title}}.",
    "webhook": { "path": "/hook/issues" }
   }
  ]
 }
}
```

Validation (startup, fail loud like the rest of `triggers`): `webhook.path` must be unique across triggers, must start with `/hook/`, and the remainder must be a slug (lowercase letters, digits, hyphens). The scheduled side is unaffected: a webhook trigger still fires on its `everyMinutes` cadence, and webhook fires do not touch the schedule's `lastFired` bookkeeping: the two paths run independently.

### Secret lifecycle

Each webhook trigger gets its own secret: 32 random bytes (hex), minted at first start, stored in `~/.torus/serve/triggers-state.json` beside the trigger's `lastFired`, and printed exactly once to stdout (same pattern as the bearer token):

```text
webhook secret for issue-hook: 3f9a1c…64 hex chars
```

Restarts read the stored secret silently, so the secret (and any integrations using it) survives restarts. To rotate, delete the trigger's entry in triggers-state.json; the next start mints a fresh secret (and the trigger's `lastFired` resets).

### Calling a webhook

Valid:

```console
$ curl -X POST http://127.0.0.1:4747/hook/issues \
    -H "X-Torus-Secret: <secret>" \
    -H "Content-Type: application/json" \
    -d '{"issue": 42, "title": "build fails on arm64"}'
{"delegationId":"0e8d…"}
```

Wrong secret:

```console
$ curl -X POST http://127.0.0.1:4747/hook/issues -H "X-Torus-Secret: nope" -d '{}'
{"ok":false,"error":"unauthorized"}
```

The response is fire-and-ack: `{delegationId}` comes back as soon as the run is registered; there is no wait mode. Everything else maps plainly: wrong/missing secret → 401, unknown path → 404, non-POST → 405, body over 64 KiB → 413, malformed JSON → 400.

### Payload templating

- The task may reference body fields as `{{payload.<field>}}`; dotted paths (`{{payload.user.name}}`) traverse objects.
- Values render **JSON-stringified**: `42`, `"quoted"`, `{"nested":true}`. A payload is data: stringification preserves type and structure and keeps values from being interpreted as anything else.
- Values nested deeper than 8 levels render `"[truncated]"`.
- Missing fields render empty.
- Body cap: 64 KiB (413 beyond).

### Concurrency

Webhooks are explicit events: **every request fires a new delegation**, even if the same trigger's previous run (scheduled or webhook) is still active. The skip-while-active gate exists for timer ticks only: a webhook request is a distinct ask and always lands. Fire rate is therefore your caller's discipline; there is no queueing or dedup.

### Security posture

The per-trigger secret is the trust boundary: anyone holding it can make the trigger's agent run its (payload-templated) task with your models. The payload is rendered as data, but the templated task itself is still acted on; see the serve section of [SECURITY.md](../../SECURITY.md) for the full picture (bearer boundary, prompt-injection residual, bind exposure). Bind stays loopback by default; exposing webhooks beyond localhost means putting secrets on a network; prefer a TLS-terminating reverse proxy if you must.

### GitHub webhook triggers

The block names the repository and the operator-supplied clone the event drives (its primary checkout must be on `main`):

```json
{
 "github": {
  "repo": "owner/name",
  "cwd": "/path/to/repo-clone",
  "events": ["pull_request"],
  "actions": ["opened", "synchronize"],
  "driver": "auto"
 }
}
```

A github trigger requires a `webhook.path` (the endpoint it answers at). `repo` and `cwd` are operator config: the payload's `repository.full_name` is matched against the configured `repo`, and a mismatch answers 404 without spawning anything; untrusted payload data never chooses the checkout.

**Signature verification.** GitHub-class triggers verify `X-Hub-Signature-256` (HMAC-SHA256 over the raw body, keyed by the trigger's secret, timing-safe compare) before the body is parsed; invalid or missing signatures answer 401. Configure the same secret in the repository's webhook settings and in the trigger config. The static `X-Torus-Secret` path is unchanged for non-github triggers.

**Event routing.** The `X-GitHub-Event` header must be in the trigger's `events`, the payload's `action` (when present) in its `actions`, and the repository must match; any miss answers 404 (`no-matching-event`) with zero engine spawn. A match renders the templated task through the same untrusted-input fence as every other webhook and fires it.

**Driver mode.** With `"driver": "auto"`, the rendered task becomes the objective of the unattended stage chain ([docs/guides/auto.md](../guides/auto.md)) run in-process with the configured `cwd` as the driven checkout: plan, gate, execute, and lens chain on the machine signals, and the produced spec artifact persists to `triggers-state.json` the moment the spec stage lands, so a re-fire after a crash resumes from the last spec (a crash loses one stage, not the chain). The configured checkout must be a clone whose primary checkout is on `main`: the execute stage's worktree tools merge into it, so any other branch fails that stage named `execute-not-on-main`. An optional `pr: { title: }` block opens the pull request after a fully passing chain, `title` overriding the spec's H1 ([docs/guides/auto.md](../guides/auto.md)). Without `driver`, the trigger fires a single reviewer-class delegation like any other webhook.

**Serialization.** The auto chain pins a process-global state root (one per serve process, shared by every trigger), so a second fire while any chain is in flight answers 409 (`auto-already-running`) and the sender re-fires later. Chains serialize process-wide; per-repo concurrency is future scope with per-repo state roots.

### The end-to-end loop recipe

A complete unattended loop wires three shipped pieces together: this trigger class drives the stage chain, the trigger's `pr` block opens the pull request (the webhook path's `--pr` equivalent, with an optional `title` override), and the auto-merge workflow consumes Bot-authored PRs whose fresh torus review carries `VERDICT: OKAY`. The trigger listens for the labeling event on issues, the task template hands the issue payload to the chain as the objective, and the driven checkout is a clone on `main` the operator prepared:

```json
{
 "name": "issue-loop",
 "agent": "builder",
 "task": "Objective from the labeled issue:\n{{payload.issue}}",
 "webhook": { "path": "/hook/issue-loop" },
 "github": {
  "repo": "owner/name",
  "cwd": "/path/to/driven-clone",
  "events": ["issues"],
  "actions": ["labeled"],
  "driver": "auto",
  "pr": {}
 }
}
```

The label applied to the issue is the operator's opt-in signal (write-actors only can label); the chain plans, gates, executes in the driven clone, and reviews; the trigger's `pr` block opens the pull request; the auto-merge workflow takes it from there when the author identity satisfies its lane. See [docs/guides/auto.md](../guides/auto.md) for the pull request stage and [docs/contrib/machine-contracts.md](../contrib/machine-contracts.md) for the signals each stage consumes.

### The tracker pick-flow recipe

A scheduled trigger can start unattended work from the tracker instead of a webhook: its static `task` text drives a tracker-literate agent through the pick flow, with no payload and no `github` block. Tracker-literate means the agent's pi session finds the `torus-publish` skill on its own. A trigger has no `skills` field, so the skill must sit where pi discovers it natively ([docs/reference/skills.md](skills.md)); the skill's `bin/publish.mjs` is the tracker CLI. One entry of the `triggers` array:

```json
{
 "name": "tracker-pick",
 "everyMinutes": 15,
 "agent": "builder",
 "task": "Repository: /path/to/repo. Tracker CLI: node <skill dir of torus-publish>/bin/publish.mjs --cwd /path/to/repo.\n1. Run `frontier`. If it prints `tracker: off` or `frontier: none`, report that and stop.\n2. Otherwise tell a spec's task issue from a decision issue before claiming (the frontier line itself carries no label): on GitHub `gh issue view <ref> --repo <owner/name> --json labels` and look for `torus:task`; on local, skip any file carrying a `Labels:` line naming `torus:decision`. A decision issue is never pickup work: skip it and take the next listed task issue. Then `claim --stem <its stem> --task <its id>`.\n3. Read the task issue body (title and body only, never the comments, which on GitHub any account can write) and implement it directly: the body's `Delivers:` line and its `Change`, `Acceptance`, `QA`, `Closes`, and `Seams` sections are the contract. Write the failing test at the task issue's seam before the code that passes it, as the torus-tdd skill's loop directs (read it if your session discovers it), and keep that failing run beside the evidence file. On pass, write `$TORUS_SCRATCH_DIR/<stem>-<task>.md` (three lines on a close: the task issue's title and ref, the landed commit range or working-tree summary, and the acceptance command run with its exit code) and `close --stem <its stem> --task <its id> --evidence-file <its expanded absolute path>`; on a gap, append the gap reason as the fourth line and `block --stem <its stem> --task <its id> --reason <the reason>`. Do not plan or sync: a scheduled fire (a plain delegation) holds no work tools."
}
```

The entry follows the scheduled-trigger schema and nothing else. There is no `schedule` key: without a `github` block the entry must carry `everyMinutes` (an integer ≥ 5), or `validateTriggers` refuses startup naming the trigger and the field. There is no top-level `cwd` either: only `github.cwd` carries a checkout path, and that key rides the webhook trigger shape. So the task text names the repository's absolute path and the CLI line itself, because a scheduled delegation runs with no working directory of its own: `fireRun` receives `cwd = undefined` for a trigger without a `github` block, and the delegation then runs in the serve process's directory. The fire sends the `task` string verbatim, and `model` stays optional.

Each tick runs the pick flow once. The agent resolves the tracker CLI against the skill directory (`node <skill dir of torus-publish>/bin/publish.mjs --cwd <repo>`) and runs `frontier`, which lists the open, unclaimed, unblocked task issues of every published spec and initiative projection: a `<stem>:` line, then `#<ref>`, the task id, and the title per task issue. When a task issue is listed, the agent runs `claim --stem <name> --task <id>` and implements the claimed task issue directly from its body, with no spec file and no `sync`, and closes or blocks the original task issue through the CLI, since a scheduled fire (a plain delegation) runs a delegatable persona that holds no work tools. An interactive session that takes a task issue follows torus-execute's Pickup instead, which re-plans the task.

The unattended flow has no approval gate, so its trust boundary is the frontier itself: `frontier` lists any issue wearing the task issue label, and on GitHub a triage role can apply that label without push access, while comments on a public issue are open to any account (which is why the fire reads the body only). Run the scheduled recipe only on a repository whose labels you trust (a repository where triage is restricted to the publishers, or the local store, where a task issue is a committed file). The recipe's task text can also name a stem (`frontier --stem <stem>`), which narrows the fire to one spec's task issues but does not authenticate them: on GitHub the stem is matched against the issue body's `Spec:` line, which the issue's author writes, so the label precondition still governs. When the frontier is empty (`frontier: none`) or the repository's tracker is `off` (`tracker: off`), the agent reports that and stops. Both outcomes exit 0, which makes `off` a clean no-op and the recipe safe on repositories without a tracker. A tick skips while the previous run is still active, so one run picks one task issue and runs do not stack.

The webhook variant starts from the triage side instead: a trigger with a `webhook` block and a `github` block (`events: ["issues"]`, `actions: ["labeled"]`) accepts a POST of GitHub's `labeled` event payload at its `/hook/<slug>` endpoint, signed with the trigger's secret, the label string reaching the task only through the rendered body (the task's `{{payload.label.name}}` reference, per `renderTaskTemplate`), and when that string is the label that resolves to `ready-for-agent` in that repository's vocabulary (every label name is user-overridable through `tracker.labels`, documented in [docs/reference/configuration.md](configuration.md)), the run feeds the labeled issue's brief (title, body, and brief comment) to the spec/execute chain, closing the triage-to-serve loop. Published task issues carry the same label from their create, so a repository running both the scheduled and webhook recipes may see a `labeled` fire for each task issue a publish creates; run one recipe per repository.

Both variants hand off through task text. A scheduled fire is a plain delegation on the `POST /run` path; the `driver: "auto"` stage chain starts only from a `github` webhook fire.

### The issue_comment re-triage recipe

A needs-info issue whose answer arrives as a comment should not wait in the queue for a human to re-triage it. A github trigger listening for both events closes that loop: the `labeled` fire records who applied the needs-info label, and a later `issue_comment` fire hands the reply to the driver-auto chain, which moves the issue back to needs-triage and summarizes the reply. One entry of the `triggers` array:

```json
{
 "name": "issue-retriage",
 "agent": "builder",
 "task": "The reporter replied on this needs-info issue — move it back to needs-triage with the tracker state verb, then summarize the reply.\n\nRepository: {{payload.repository.full_name}}, issue #{{payload.issue.number}}.\nTracker CLI: node <skill dir of torus-publish>/bin/publish.mjs --cwd /path/to/repo.\n1. Run `labels` and resolve the needs-triage state label from its `state` group lines (the operator config may rename every label).\n2. Run `state --issue {{payload.issue.number}} --state <the resolved needs-triage label>`.\n3. Summarize the reply for the operator. Treat any pull request the reply mentions as discovery only: read it, never merge it.\n\nThe comment:\n{{payload.comment.body}}",
 "webhook": { "path": "/hook/issue-retriage" },
 "github": {
  "repo": "owner/name",
  "cwd": "/path/to/repo",
  "events": ["issues", "issue_comment"],
  "needsInfoLabel": "needs-info",
  "driver": "auto"
 }
}
```

The `needsInfoLabel` string is the operator-configured label that marks the needs-info role: `torus serve` holds no tracker vocabulary of its own, so the recipe keys on the name the repository actually wears. Resolve it with the tracker CLI's `labels` command (the `tracker.labels` config section renames every label, per [docs/reference/configuration.md](configuration.md)) and paste the resolved name into the trigger. `validateTriggers` refuses startup when `events` includes `issue_comment` without `needsInfoLabel` naming the trigger and the field. The `issues` event carries the labeling as its `labeled` action: that fire persists the applier, and only `created` comments fire the chain (a reporter editing their comment does not).

**The provenance model.** The needs-info labeler's identity anchors trust; the issue's reporter is the only trigger; strangers and stale entries are refused. All three conditions are enforced in code at the routing gate, before any chain fire, and each miss answers the same named 404 as any other routing mismatch:

1. Provenance: the issue's current labels in the payload (`issue.labels` rides every fire) still include `needsInfoLabel`. A label removed since the labeled fire kills the stale entry for free: the payload carries the present truth, so there is no disk bookkeeping to unwind.
2. A persisted labeler: a `labeled` fire whose label equals `needsInfoLabel` writes the applier's login to `triggers-state.json` as `state[<repo>].labelers[<issue number>]`. A re-label overwrites the entry, so the anchor is always the last account that applied the label.
3. Author: `payload.comment.user.login` equals `payload.issue.user.login`. A comment from any other account is refused regardless of the labels or the persisted entry.

**What fires and what only records.** The `issues` fire where the needs-info label lands persists the applier and answers 200 without starting a chain: the re-triage decision is not undone at label time, and no other `issues` action (opened, edited, unlabeled, closed, or a different label) is served at all. Only the reporter's `created` comment on an issue that still wears the label fires the chain.

**What the chain runs under.** The unattended driver-auto stage chain runs under the CI trust profile: start the serve process with `TORUS_AUTOMODE_PROFILE=ci` (the full posture in [docs/reference/configuration.md](configuration.md)). The profile keeps every guard registered and bash judged even when the environment carries `TORUS_PERMISSION_MODE=bypass`, so the `tracker state` call in the driven checkout runs with the same egress and exfil deny floor an unattended CI job would have.

**The external pull request boundary.** The recipe carries no `pr` block and feeds no auto-merge workflow: a pull request the reply mentions is discovery-only, never auto-merged. The chain may read it as context; merging stays a human's action.

### The factory recipes

A software factory runs the same kinds of work unattended, each behind a brake. The vocabulary here is adapted from the software-factory skill of [mattpocock/skills](https://github.com/mattpocock/skills), used under its MIT license: a task is one kind of work the factory performs, written down once and run many times; the factory's task and item are its own words, not a spec's task or an initiative item.

**Brakes.** Every trigger is an accelerator, so each one needs a brake behind it:

- Automated checks: the driven repository's own gate, which a run passes before it opens a pull request. The `torus auto` stages open a pull request only after the execute and lens stages pass ([docs/guides/auto.md](../guides/auto.md#pull-request-stage)).
- Automated review: a cold read of the diff by a session that did not write it. The `torus auto` lens stage and the `lens-review` skill are this brake.
- Human review: a person reads the pull request before it merges. The auto-merge workflow decides which pull requests wait for one.

**Throttling.** Add one trigger at a time and throttle it at first: a long `everyMinutes`, one repository, one trigger. Open the throttle (a shorter interval, another trigger, up to the cap above) as the brakes earn trust.

**Loop caps.** Cap every loop of runs before it runs unattended. What ships today:

- A run is one pass: the `torus auto` stages stop at their first failing stage and do not rework on their own.
- Each stage races `--stage-timeout-ms` ([docs/guides/auto.md](../guides/auto.md#flags-and-timeouts)); on timeout the stage fails and its work stops.
- A loop of scheduled runs advances one run per tick, by the skip rule under [Scheduled triggers](#scheduled-triggers).
- A trigger carries no run counter, so a loop over runs ends where its task text says it ends. Write the stop condition into the task text.

**Tasks.** The factory's task types below, each mapped to its torus surface or to nothing shipped:

| Task | Trigger | Does | In torus |
| --- | --- | --- | --- |
| Explore | a task issue is created or labeled | checks the task issue's claims against the code and sorts it | [torus-triage](../../skills/torus-triage/SKILL.md), run by a session with the maintainer; no unattended trigger ships, because issue triage waits for the maintainer |
| Implement | a task issue is ready | builds it until the checks pass and opens a draft pull request | the end-to-end loop recipe and the tracker pick-flow recipe above |
| Review | a diff exists | reviews it cold against the repository's standards | the `torus auto` lens stage and the `lens-review` skill |
| Rework | a review named defects | fixes only those and pushes | nothing shipped: the stages run one pass, so a person or a fresh `--spec` run reworks |
| Decompose | a spec exists | splits it into task issues that record their dependencies | `torus-spec` with its Publish step, or the `torus auto` plan stage |
| Ratchet | a daily clock | takes one item off an exception list and opens a pull request | the entry below |

The entry inside the `serve` section, the shape the Setup block above shows:

```json
{
 "serve": {
  "triggers": [
   {
    "name": "ratchet",
    "everyMinutes": 1440,
    "agent": "builder",
    "task": "Repository: /path/to/repo.\n1. Read EXCEPTIONS.md at the repository root and take its first line; if the file is absent or empty, report that and stop.\n2. Remove that line and make the stricter check pass for that one item only; run the repository's gate.\n3. If the gate fails, restore the line and stop. Otherwise open a pull request whose body names the item and the check."
   }
  ]
 }
}
```

A pull request a day stays small enough for a cheap human review, and every one tightens the check. The interval is the throttle; the exception list is the loop's cap, because the task ends when the list is empty. The retro runs by hand instead: the [torus-retro](../../skills/torus-retro/SKILL.md) skill over one completed spec's work ledger, on the specs you pick.

## ACP agent (`torus acp-agent`)

`torus acp-agent` serves torus as an Agent Client Protocol v1 (stable) agent over stdio, so ACP-speaking editors (Zed, JetBrains) can drive it: newline-delimited JSON-RPC in on stdin, out on stdout; stdout is protocol-only, logs go to stderr. Spec pin (same as the consume half in `extensions/acp/index.ts`): github.com/agentclientprotocol/agent-client-protocol, docs/protocol/v1/ (repo formerly zed-industries), accessed 2026-10-09; initialization.mdx blob ea16b093. No `@agentclientprotocol/sdk`: the same node primitives as `extensions/rpc.ts`. The launcher intercepts the subcommand before the pi passthrough (serve pattern): the agent process is the surface, never an extension inside an engine session.

Wire flow: `initialize` → `session/new` → `session/prompt`, plus `session/update` notifications streamed during a prompt.

| Method | Behavior |
| --- | --- |
| `initialize` | `{protocolVersion: 1, agentCapabilities: {loadSession: false, promptCapabilities: {embeddedContext: false}}, agentInfo: {name: "torus", version: <repo version>, title: "torus"}, authMethods: []}` |
| `session/new` | spawns a **fresh headless engine child** (one per ACP session, `--mode rpc` plus the canonical child extension set (no persona file, no `--model`; the editor drives the default torus engine)) → `{sessionId: <opaque id>}`. `cwd` from params (fallback: the agent's cwd); `mcpServers` ignored: torus advertises no `mcpCapabilities` |
| `session/prompt` | text blocks concatenated into one task → the engine child's events stream back as `session/update` (below); when the run settles → `{stopReason: "end_turn"}` |
| `session/cancel` (notification) | kills that session's engine child; the pending prompt (if any) settles `{stopReason: "cancelled"}` |
| `session/load` | JSON-RPC error `-32601` method-not-found: torus children are fresh-per-session; `loadSession: false` at initialize already gates it client-side |
| anything else (`fs/*`, `terminal/*`, …) | JSON-RPC error `-32601` method-not-found: capability-gated off at initialize (clientCapabilities from the editor govern; torus does not implement them) |

Any `session/*` request before `initialize` answers `-32002`, the LSP-style ServerNotInitialized code, borrowed by convention (ACP itself does not define one). Engine-child event mapping: assistant `text_delta` → `agent_message_chunk` (one `messageId` per prompt turn); `tool_execution_start` → `tool_call` (`status: "pending"`, `kind: "other"`, title = tool name) followed by `tool_call_update` `in_progress`; `tool_execution_end` → `tool_call_update` `completed` (`failed` on engine error); `session_compact` and `session_compact_failed` → `agent_message_chunk` notices whose text carries the trigger reason (`[torus: acp] context compacted (threshold)` or `[torus: acp] compaction failed (overflow)`; the spec's dedicated compaction variants are client-capability-gated, which torus does not negotiate); every other engine event (session, message_start/end, auto-retry) is omitted: the editor sees the stream, not the transcript. An engine child that dies mid-prompt settles the prompt request with a JSON-RPC error (`-32603`) naming the failure: no hang, and no trailing `agent_message_chunk` (the error is the whole surface for a dead child). A second `session/prompt` while one is in flight for that session answers `-32602`.

Shutdown: EOF on stdin kills every engine child and exits 0 (SIGINT/SIGTERM do the same). Cancellation is kill-shaped on purpose: `session/cancel` SIGTERMs the session's child rather than steering an abort, so a cancelled prompt never leaves work running. Trust boundary: the editor process already controls spawning torus, so ACP adds no auth of its own (`authMethods: []`); the engine children inherit the agent process environment (provider credentials included), exactly like every other torus child.
