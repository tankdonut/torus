# torus gateway

`torus gateway` runs one deployed conversational agent end to end from the stock torus image: it boots a deployed **agent** from a fail-closed agent spec, seeds its content, schedules its automations, connects its Telegram channel, and serves `/health` for orchestration. Like `torus serve`, the process is the surface, never an engine session; one gateway process runs one agent, one channel, one bot token.

## Setup

The launcher intercepts `gateway` before the engine passthrough:

```sh
torus gateway --spec /opt/agent/spec.json --data /data
```

| Flag | Meaning |
| --- | --- |
| `--spec <path>` | the agent spec (boot contract, below); missing or invalid → exit 1 naming the JSON path |
| `--data <dir>` | the agent data dir: the state root for seeding, scheduler state, approvals, sessions, and the per-agent agent dir; missing → exit 1 |
| `--port <n>` | override the HTTP listener port (default `4748`; serve owns 4747) |
| `--bind <addr>` | override the bind address (default `127.0.0.1`) |

`GET /health` → `{ok: true, version}`; the Docker image carries a matching `HEALTHCHECK`. A deployable compose example lives at `deploy/compose/` in the repository.

## Boot sequence

Fail-loud and ordered; any step throwing aborts the boot with the reason:

1. Load the agent spec (fail-closed loader, below); loader warnings go to stderr.
2. Seed content: workspace first boot, skills and docs replaced every boot, agent-owned files reconciled (conflicts reported, never overwritten).
3. Prepare the per-agent agent dir at `{data}/agent/` (created if missing).
4. Write `agent/models.json` when the spec declares compatible providers (credential-gated); write `agent/mcp.json` and `agent/gateway-agent.json` (the session-side config).
5. Recover the approval store: approvals pending at restart are denied with the restart reason.
6. Start the automation scheduler when the spec declares an automations dir.
7. Start the Telegram channel; without a resolvable bot token the channel starts inert and the gateway stays healthy.
8. Serve `/health`.

## The agent spec

A JSON file, fail-closed: an unknown key at any level aborts the boot naming the JSON path. Value tokens: `{env:VAR}` resolves from the environment (a missing unguarded variable is an error) and `{data}` resolves to the data dir. Guarded entries (`if_env` listing environment variables) resolve lazily and go inert, with a warning, when any listed variable is unset. `split_csv` turns a comma-separated environment value into a list; `merge` unions list values with the stored list.

| Section | Keys |
| --- | --- |
| `agent` | `name` |
| `model` | `primary`, `fallbacks`, `compatible[{name, baseUrl, apiKeyEnv}]` |
| `channel` | `botToken`, `dmAllowlist`, `groups{<id>.{requireMention, allowFrom}}`, `topics{<name>.{topicEnv}}`, `mediaMaxMb`, `streaming{mode, progress{label, labels, maxLines, maxLineChars, toolProgress}}` |
| `memory` | `search.{enabled, extraPaths}` |
| `mcp[]` | `name`, `command` XOR `url`, `args`, `env`, `headers`, `if_env`, `timeout` |
| `approvals` | `gatedTools`, `timeoutMs`, `topicEnv`, `severity` |
| `automations` | `dir`, `model`, `defaultTools` |
| `seed` | `workspace`, `skills[]`, `docs[]` |

`channel.botToken` is the defined presence exception: a `{env:VAR}` reference to an unset variable yields a warning and an inert channel instead of a boot error.

`channel.streaming` turns progress streaming on for one deployment. The default is `mode: "off"`, so specs without the section boot unchanged. Keys, types, and defaults:

| Key | Type | Default |
| --- | --- | --- |
| `streaming.mode` | `off` or `progress` | `off` |
| `streaming.progress.label` | label text, or `false` to hide the label | unset |
| `streaming.progress.labels` | list of label text | unset |
| `streaming.progress.maxLines` | positive integer | `8` |
| `streaming.progress.maxLineChars` | positive integer | `120` |
| `streaming.progress.toolProgress` | boolean | `false` |

A string `label` pins that one label. With `label` unset, `labels` replaces the default pool (`Working`). `label: false` hides the label.

Label values resolve `{env:NAME}` and `{data}` tokens like other spec strings. Unknown keys and values outside those types abort the boot naming the JSON path.

### Model resolution

When `model.compatible` entries are declared, the boot writes `models.json` into the agent dir: one provider entry per compatible entry, `apiKey` carried as a `$ENV` reference (never a resolved value), `api` fixed to `openai-completions`, and the model ids whose provider prefix matches the entry's name listed under it. Every declared `apiKeyEnv` must be present at boot (fail-loud naming the variable); model ids with no matching compatible entry are boot errors.

### MCP resolution

`mcp[]` entries become the engine's `mcp.json`: stdio entries map to `command`/`args`/`env`, remote entries to `url`/`headers`; `if_env`-unsatisfied entries are dropped; header and env values pass through verbatim as `${VAR}` references (the engine resolves them in-session; the gateway validates that referenced variables exist). Server names must match the engine's charset (letters, digits, `_`, `-`); the written file is shape-checked before boot completes.

## Automations

Automation jobs are markdown files in `automations.dir`: a frontmatter header over a prompt body. Header keys: `name`, `every` or `cron` (exactly one), `deliver` (`announce` or `no-deliver`), `topic-env`, `tools`, `model`, `trigger-script`. Unknown keys, duplicate keys, duplicate job names, and missing schedules abort the boot naming the file and field; `trigger-script` is unsupported and rejected. `every` parses durations (`15m`, `1h30m`, `0.25h`); `cron` requires a 5-field expression. `{{JOURNAL}}` and `{{DOCS}}` in the body resolve to the workspace journal and docs directories.

A job omitting `model` inherits `automations.model`; a job omitting `tools` inherits `automations.defaultTools`; both unset means the engine child's own defaults. Jobs fire as session-free delegations with skip-while-active per job; `lastFired` state persists in the data dir and a restart fires each missed job once, staggered. A failed job pushes a canned per-cause failure alert to the delivery sink; `no-deliver` success pushes nothing.

The channel delivers `announce` jobs to the job's resolved topic target and routes session reply text to the default chat target. Delivery failures surface as named, token-scrubbed log lines.

## Channel policies

Telegram: DMs from senders outside `dmAllowlist` are ignored; groups outside `groups` are ignored; a group with `requireMention` ignores unmentioned messages; senders outside a group's `allowFrom` are ignored. Forum topics route through `topics` (each `topic-env` names the environment variable holding the topic id). Media over `mediaMaxMb` (default 20) is dropped with the cap named. Callback queries (inline-button answers) are validated against the same allowlists.

## Commands

The gateway intercepts three Telegram commands before the agent sees them: `/new` and `/reset` start a fresh session, and `/status` replies with a self-report. An update only counts as a command when its whole text is the command, with an optional `@botname` suffix and trailing whitespace; anything else (`/help`, a command embedded in a sentence) flows to the agent as ordinary inbound text.

Authorization rides the channel policies above: an update the policy drops never reaches the command intercept. Commands get no mention-gate bypass, so in a group whose entry sets `requireMention`, a bare `/new` is dropped with the rest of the unmentioned traffic.

`/new` and `/reset` restart the engine session through the session supervisor's deliberate restart: the current child stops through the stop ladder without the drain (messages parked during the window dispatch into the new child), pending approvals are denied with the restart reason before the new child starts, and the new child skips the resume path, so the next turn opens a new session file. The sender's chat receives `New session started.` once the new child is up, or `session restart failed: <cause>` (token-scrubbed) when the restart throws.

`/status` replies with the gateway's self-report, one `key: value` line per field: process uptime, the turn queue's parked message count, pending approvals, the current child's age, and the last error (`none recorded` in this release: no structured error surface exists yet).

At boot the poller registers the three commands with Telegram's command menu (`setMyCommands`); a registration failure costs one scrubbed log line, never the boot.

## Approvals

A tool call whose name appears in `approvals.gatedTools` blocks until an approver answers the card posted to the approvals topic: allow-once unblocks, deny blocks with the deny reason, and the approval store owns the deadline (timeout denies with the store's reason). A gateway restart denies every pending approval with the restart reason. An unreachable gateway blocks fail-closed. Ungated tools pass through untouched.

## Heartbeat migration

OpenClaw's `agents.defaults.heartbeat.*` keys have no torus equivalent: a heartbeat is an automation job (the `liveness` job in the compose example). When migrating an agent-base spec, delete the heartbeat keys and ship the liveness job as content; set `automations.defaultTools` to preserve agent-base's bounded job-tool default.

## Environment

| Variable | Role |
| --- | --- |
| `TORUS_GATEWAY_BOOTSTRAPPED` | internal: marks the strip-types re-exec so it cannot loop |
| `PI_CODING_AGENT_DIR` | points engine children at the per-agent agent dir (the session-side extensions read `gateway-agent.json` from it) |
| `GATEWAY_BRIDGE_SOCKET` | internal: the unix socket path the gateway passes to the spawned session for the bridge |
