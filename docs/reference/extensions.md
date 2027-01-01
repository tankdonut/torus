# Extension reference

torus is composed through the `pi.extensions` manifest in `package.json`. Load order is manifest order, and a new extension loads only after you add it there. Delegated children load a child-safe subset via spawn args (see [Child set](#child-set)), so children cannot recurse delegations.

This page covers every entry's purpose, tools (exact names), slash commands, shortcuts, hooks, and env vars. Sources: the extension sources under `extensions/`. `tests/docs-coverage.test.mjs` keeps this file honest: every manifest entry, registered tool name, and `TORUS_*` env read must appear here.

## Reading this file

Each catalog section follows one shape: a purpose line, a tools table, then labeled lines for commands, shortcuts, hooks, env, and interactions. Two cross-cutting guides live elsewhere: [docs/reference/serve.md](serve.md) for the HTTP server and the ACP agent role, and [Child set](#child-set) for what delegated children load.

The cast, defined once so the catalog stays terse:

- **Delegated child**: an engine process the lead session spawns to run one task on a roster agent. Children load the child-safe extension set and cannot delegate further.
- **Persona**: the agent identity the main session wears. One persona per `agents/*.md` file; `alt+p` cycles them.
- **Roster**: the parsed set of `agents/*.md` definitions. Delegation targets and the persona cycle both draw from it.
- **Team member**: a long-lived engine process inside a persistent team. It communicates through file mailboxes and a shared tasklist, not through the parent transcript.
- **ACP agent**: an external agent speaking the Agent Client Protocol. torus consumes them as delegatable children and serves as one itself (`torus acp-agent`).
- **Codemode**: an engine mode where a sandboxed JavaScript script calls tools and non-LLM models, and only the script's output reaches the model. `exposure: "codemode"` hides a tool behind codemode scripts.
- **Engine pin**: the `@earendil-works/pi-coding-agent` version pinned in `package.json`. Every shipped binary carries it.
- **srt**: `@anthropic-ai/sandbox-runtime`, the sandbox runtime the `sandbox` extension builds on.

## The entry bar

A manifest entry never imports another entry's internals: entries import non-entry modules and their own directory only. Shared code lives in non-entry modules under `extensions/`, such as `config/`, `models/`, `automode-policy/`, `acp/`, and single-file modules like `delegation.ts`. `tests/no-cross-entry-imports.test.mjs` enforces the rule.

Add a manifest entry when the directory has all three of:

- **Its own load profile**: main-only, delegated-child, or deferred loading.
- **Its own failure domain**: it can fail without taking other features down.
- **Its own user-facing surface**: tools, commands, hooks, or a named behavior it enables or documents as a unit.

Keep the directory a non-entry module when the code is library-shaped (pure functions other entries import), a shim over an npm package, or a feature with no registrations of its own.

Entries also draw the child boundary: delegated children load a fixed entry subset by path (`childExtensionArgs` in `extensions/engine-child.ts`).

## Message prefixes

Text torus injects carries one bracket prefix, chosen by audience. Text the model reads uses `[torus <area>]` with no colon: wake markers (`[torus monitor] "ci" output changed`), recovery guidance, handoff notes, and the mode label. Per-turn context blocks are the exception in shape, not audience: they use the `<torus-…>` tag convention (`extensions/context-block.ts`). Text only the operator reads (stderr, the interactive terminal, editor surfaces) uses `[torus: <area>]`: sandbox diagnostics, platform, chains, deferred-packs, interactive, and the ACP compaction notices. The sandbox block-reason notices keep `[torus: sandbox]` on the model-facing side too, because `classifyDenial` parses that exact shape.

## Torus-native extensions

### `mcp`

Registers two remote MCP servers in-session via pi's `registerMcpServer`: **context7** (library docs lookup) and **grep_app** (public GitHub code search).

No tools, commands, or hooks. No filesystem or state.

- **Env:** none
- **Interactions:** `/doctor` probes the wiring; loaded into every delegated child

#### Statusline count

The connected-server count renders in the unified `torus` statusline segment (`mcp:2`; pi-lsp-client's footer status is absorbed into the same segment right after it as `lsp:N`, see the `ui` section). A server counts only once its `mcp__<server>__<tool>` entries appear in the active tool set: registered-but-down shows `mcp:0` in warning color, connected shows success.

The `ui` extension polls the count on `session_start` and every `turn_start`, plus a short settle-poll after each `session_start`. pi emits no event when a connection comes up, so the poll repaints the count as background connections settle; without it the statusline would read `mcp:0` until the first prompt.

#### MCP spec status

The pinned engine opens every MCP connection on the **2025-11-25** revision with an `initialize` handshake (its own docs cite `modelcontextprotocol.io/specification/2025-11-25`, e.g. the server resources page). It also speaks the **2026-07-28** GA revision, the ecosystem's stateless direction. That revision drops protocol sessions, the `initialize` handshake, and stream resumability.

When a server rejects `initialize`, the engine switches to `2026-07-28` after a `server/discover` request. Set `"protocol": "2026-07-28"` in `mcp.json` to select that revision for a server that speaks both. The TypeScript SDK's v2 line (`@modelcontextprotocol/server` + client) implements the stateless revision, while v1.x is maintenance-only.

torus holds no SDK dependency of its own; the engine's MCP client owns the protocol. Prefer MCP servers that work stateless-agnostically (most stdio servers do).

#### Exposure policy

Both servers keep `exposure: "direct"`: the lead session uses context7 and grep_app daily, so their `mcp__<server>__<tool>` tools are declared there like built-ins. Delegated children reach MCP only through their `tools:` whitelist globs. `--tools` replaces the whole selection, so a glob like `mcp__grep_app__*` is what makes a registered server callable in that child:

| Persona | MCP access |
| --- | --- |
| `explorer` | grep_app, via the `mcp__grep_app__*` glob |
| `librarian` | context7 and grep_app |
| `builder`, `critic`, `dreamer`, `looker`, `reviewer` | none (MCP is a researcher surface, and builder's web tools already cover doc lookup) |

If main-session context cost ever justifies slimming, the documented lever is `exposure: "codemode"` (or per-tool `toolExposure` patterns) on `registerMcpServer`, pushing the servers behind codemode scripts. Recorded here, deliberately not pulled yet.

### `providers`

GLM model routing: the model fallback chains every delegation path walks, plus user-configurable chains, alternate providers, and per-model concurrency caps via the unified config's `chains` section. The library half (chains, resolution, concurrency caps, credential helpers) lives in `extensions/models/`, a non-entry module; the entry keeps only the `pi.registerProvider` factory.

No tools, commands, or hooks.

- **Interactions:** roster and team-runtime resolve chains through it; the `ui` statusline shows provider availability

#### Model chains

Registers no providers of its own: the chain providers `zai`, `opencode-go`, and `radius` are all built into stock pi. Authenticate via `/login zai`, `/login opencode-go`, and `/login radius`, through their env vars (`ZAI_API_KEY`, `OPENCODE_API_KEY`, `RADIUS_API_KEY`), or through a models.json `apiKey`. Built-in chains: primary `zai/glm-5.4 → opencode-go/glm-5.4 → radius/glm-5.4 → zai/glm-5.3-flash → opencode-go/glm-5.3-flash → radius/glm-5.3-flash`, fast `zai/glm-5.3-flash → opencode-go/glm-5.3-flash → radius/glm-5.3-flash`. Both chains order by model first, and each Radius leg sits last for its model: Radius legs draw on Radius credit (a membership or pay-as-you-go), so a chain reaches one only after the same model fails on both subscription providers.

Chain resolution credential-gates the built-in providers with a presence-only check: a provider counts when any source answers (its env var holds a non-empty value, the engine's auth.json has a stored credential, or its models.json entry carries a non-empty `apiKey`; an unresolved `$NAME` literal counts, the engine expands it at request time). No credential value is ever read, logged, or stored by the gate. A credential-less provider prints one startup notice naming the provider and its env var, and its chain entries filter out of every resolution; `providers`-section declarations stay un-gated (their auth is endpoint-specific and not introspectable generically).

The `chains` section of the [unified config](configuration.md#the-unified-config-file) (`config.json` under `TORUS_HOME`, default `~/.torus`) overrides either built-in chain wholesale. Shape `{"primary": ["provider/model", …], "fast": […]}`, read per call so edits apply without a restart:

| Condition | Result |
| --- | --- |
| A tier is a non-empty array of non-empty model ids | That tier is overridden |
| An absent, empty, or malformed tier | falls back to that tier's built-in chain (mixed validity is fine: a valid `primary` beside a malformed `fast` overrides only `primary`) |
| A config.json that is not valid JSON | Warns on stderr naming the file; both chains stay at the built-in defaults |
| A `chains` section that is not a JSON object | Warns on stderr naming the section; both chains stay at the built-in defaults |
| Unknown tier keys | Ignored |

Overridden entries ride the same provider-availability filter as the defaults: a model whose provider is not credentialed is skipped. Agent frontmatter `model:` pins still win over any chain head, with fast-tier-only mode as the one exception (below).

Fast-tier-only mode (`torus --flash`, or `TORUS_FLASH=1`) resolves the primary tier as the fast tier: a `chains`-section `fast` override applies when present, else the built-in flash chain. Every consumer resolves through the same function, so the change reaches all of them at once: delegation walks and the in-session walker never reach a primary-only model, while team member bootstrap, [`roster`](#roster) chain heads, and the `primary` and `fast` shorthands all resolve flash. An exact id outside the fast chain is handled like a credential-less model: a per-run `model` override naming one rejects with `Invalid model`, a frontmatter `model:` pin to one defers to the chain head, and `availableModels` leaves it out. [`model-fallback`](#model-fallback) adds the session half at `session_start`: a model off the fast chain moves to the first fast model the shared resolver returns (credentialed, and outside the no-work cooldown unless the whole chain is cooled, where the resolver's possibly-dead-head contract applies) with an accent `flash` statusline chip marking the mode, and a model already on the chain stays, so a resumed session keeps its recorded model. That pin also runs in delegated children and team members, so a team member whose spec names an exact id off the chain starts on flash as well. With no credentialed fast model the session keeps its engine-picked model, the chip still marks the mode, and the first delegation reports the empty chain. `roster`'s text carries a flash-mode line so the lead sees the mode when it plans delegations.

#### Radius

[Radius](https://radius.earendil.com/docs) is Earendil's paid extension of Pi: a curated model catalog behind one account. You pay for it with a membership or with pay-as-you-go credit. The engine ships the `radius` provider, so torus registers nothing for it and gates it like the other built-ins:

- **Sign in:** run `/login radius` in a session or `pi auth login radius` in a terminal. The engine files the login under `radius` in auth.json, where the credential gate reads it.
- **Agents and CI:** create a service account and an API key on the Radius website, then set `RADIUS_API_KEY`. Delegated children inherit the variable with the rest of the environment.
- **Other models:** Radius serves more than the GLM models the built-in chains name. Pick from the account's catalog with `/model`, then list any of its ids as `radius/<model-id>` in the `chains` section. An exact id also works as a per-run `model` override once a chain tier lists it.
- **Per-account catalog:** Radius replaces its shipped model list with the account's catalog, and an organization can disable a model. The session walker passes over a chain entry the registry lacks. A delegation that starts on one fails with `404 Not Found`, the walk continues down-chain, and the failed leg sits out the cooldown.
- **Decision models:** Radius ships decision models, and the other built-in chain providers ship none. See [`automode`](#automode) for how a Radius login changes the permission judge.
- **Concurrency:** Radius answers a request over its limits with HTTP 429 and publishes no per-model numbers, so Radius legs stay uncapped until you add `concurrency` entries for them.
- **MCP server:** `pi auth login radius` adds the Radius MCP server to `~/.pi/agent/mcp.json`, and `/login radius` inside a session asks before doing the same. torus neither registers that server nor blocks it.

#### Concurrency caps

The same section's optional `concurrency` map (`{"provider/model": <positive number>}`) sets how many parallel delegation runs a model may carry before provider account-level concurrent-session limits start rejecting requests (HTTP 429 with Z.ai business code `1302`). Providers publish no stable numbers: Z.ai's caps are per-account, per-model, in-flight request counts, tier-dependent and dynamically adjusted, so the built-in defaults in `MODEL_CONCURRENCY_DEFAULTS` (`extensions/models`) mirror widely reported GLM Coding Spec figures (`zai/glm-5.4`: 5, `zai/glm-5.3-flash`: 50) and exist as sizing hints, not a rate limiter. A config entry wins per model and defaults fill the rest; a non-object map, or an entry that is not a positive finite number, warns naming the origin and is ignored per model.

The caps surface in three places: `torus_roster` lists each credentialed model's cap, the delegation system prompt tells the lead to size fan-outs within them, and `torus_delegate`/`torus_fanout` prepend a warning to their result when running delegations plus the planned batch would push a model over its cap. The warning is advisory (no queueing, no refusal); the engine's own retry path still handles any 429 that slips through. Uncapped models (no default, no override) are treated as unconstrained, and team members are not counted (they idle between turns, and the default member model is the flash tier).

Dispatch honesty rides the same result text: all three delegation tools scan each authored task for tool names that other personas grant but the target's `tools:` allowlist withholds, and prepend a warning naming the tool and the options (dispatch a persona that has it, land the artifact from the child's returned text, or reword). The candidate universe comes from the roster itself (the union of every persona's entries, wildcards honored as coverage), so there is no static tool list to drift; names no persona grants are skipped because a child without them fails loudly with unknown-tool anyway. The scan reads authored task text only, so a chain step's carried prior output cannot false-positive it.

#### Alternate providers

The same section's `providers` map registers compatible endpoints through the engine's `pi.registerProvider`: one entry per server, models addressable in chains as `<provider-name>/<model-id>`.

| Field | Rule |
| --- | --- |
| `baseUrl` | Non-empty |
| `api` | One of the engine's supported ids: `openai-completions`, `openai-responses`, `azure-openai-responses`, `openai-codex-responses`, `anthropic-messages`, `mistral-conversations`, `bedrock-converse-stream`, `google-generative-ai`, `google-vertex`, `pi-messages` |
| `models` | Non-empty array; each takes a non-empty `id`, optional `name`, and the knobs the engine already knows (`contextWindow`, `maxTokens`, `reasoning`, `input`), defaulted the way the engine's own bare entries default: text-only, no reasoning, zero cost, 128k context, 16k output. Unknown extra fields ignored |
| `apiKey` | Optional; an env ref the engine expands at request time (e.g. `"$OPENROUTER_API_KEY"`) |

A keyless local endpoint needs none: a dummy key equal to the provider name is supplied, the exact trick the pinned engine's own `docs/models.md` compatible-endpoint example uses for Ollama (`{"providers": {"ollama": {"baseUrl": "http://localhost:11434/v1", "api": "openai-completions", "apiKey": "ollama", "models": [{"id": "qwen2.5-coder:7b"}]}}}`, there via the engine's `models.json`, here via the chains config so torus chains can route to it).

An invalid entry (missing/empty `baseUrl`, unknown `api`, empty `models`, a model without an `id`) warns on stderr naming the provider and is SKIPPED: valid siblings still register and the built-in chains hold. A `providers` value that is not an object is ignored the same way, and an entry the engine itself rejects degrades to the same skip. A declared provider counts as available, so its models pass the roster's availability filter without a torus-side credential gate; auth is the engine's to resolve. pi-ai's `KnownProvider` ids ship no `ollama`/`lmstudio`, so for local servers this compatible-endpoint registration IS the mechanism (the engine's separate llama.cpp router path is untouched).

Recipes:

```json
{"fast": ["ollama/gemma3:12b"], "providers": {"ollama": {"baseUrl": "http://127.0.0.1:11434/v1", "api": "openai-completions", "models": [{"id": "gemma3:12b", "name": "Gemma 3 12B"}]}}}
```

```json
{"fast": ["openrouter/z-ai/glm-4.7"], "providers": {"openrouter": {"baseUrl": "https://openrouter.ai/api/v1", "api": "openai-completions", "apiKey": "$OPENROUTER_API_KEY", "models": [{"id": "z-ai/glm-4.7", "contextWindow": 200000}]}}}
```

openrouter is a `KnownProvider`, but registering it here wires the env-ref key without `/login`. Registration runs wherever this extension loads: the main window resolves chain ids and titles; delegated children spawn with the resolved `--model` id and otherwise rely on engine-built-in providers and the engine's own `~/.pi/agent/models.json` endpoints.

### `model-fallback`

The in-session chain walker, loaded by the main session and by every delegated child. pi's auto-retry re-hits the same model; once it gives up, the walker gives the session the down-chain behavior inside itself. When a run settles on an engine-signaled model-error turn, the walker switches the session to the next credentialed chain candidate via `pi.setModel`, drops the failed attempt from model context (the raw error message stays in session history), and requests one boundary continuation so the next model re-runs the turn. Same session, same transcript, context kept. The failed model joins the process's no-work cooldown: the main session's memo is the one delegations, team-member bootstraps, and ambient titling consult; a child's memo is its own.

The walk never fires when the session's current model sits outside both chains (a model the user picked outside torus's chains stays the engine's own business), when the chain is exhausted behind it, when the failure is a context overflow (compaction recovery owns that), or when `pi.setModel` reports no auth for the target; in each case the error surfaces as before. A chain entry the engine's registry does not know is passed over for the next one, which covers a Radius model the account's catalog lacks and, in a child, a provider only `providers` registers. A quota-exhausted provider therefore degrades into the next chain leg instead of a dead session; with the built-in chains a Z.ai weekly or monthly limit on `zai/glm-5.4` hands the turn to `opencode-go/glm-5.4`, then to `radius/glm-5.4`, then to `zai/glm-5.3-flash`, then to `opencode-go/glm-5.3-flash`, then to `radius/glm-5.3-flash`.

In a delegated child the walker's note (`↻ <model> produced no work — falling back to <next>`) reaches the parent as an `extension_ui_request` event and lands in the run's action log beside the engine's own `auto_retry_start` and `auto_retry_end` lines and its stream errors, so the tmux pane and the fleet detail show every retry and every fallback of one run in one transcript. [`roster`](#roster) reads the model behind the child's last assistant turn: a child that fell back in-session and still settled with dead work resumes roster's walk after the model it reached instead of respawning the legs it already tried, and one that succeeded carries a single in-session note.

- **Hooks:** `session_start` clears the pending turn and, under fast-tier-only mode, moves a model off the fast chain to its head and sets the `torus:flash` chip; `turn_end` records an errored assistant turn; `agent_before_settle` switches the model, drops the failed entry from context, and continues the run
- **Interactions:** `providers` (chain resolution and the no-work memo), `extensions/engine-child.ts` (the child set)

### `roster`

The delegation core: parses `agents/*.md` into the roster and spawns the pinned engine as a child per delegation.

| Tool | Purpose |
| --- | --- |
| `torus_roster` | List agents, chains, credentialed providers, and per-model concurrency caps |
| `torus_delegate` | Run one self-contained task on a roster agent; accepts `agent`, `task`, `handle`, `skills`, `cwd`, `model`, `background`; live `renderCall`/`renderResult` |
| `torus_results` | Read a delegation record's full final output by `id` (status, turns, cost, duration), or list recent records, optionally filtered by `status` |
| `torus_steer` | Steer a running delegation mid-run by `handle` or `id` with a `message`, through the same registry control the operator's `@handle` input and the fleet browser's `s` key use; live `renderCall`/`renderResult` |
| `torus_stop` | Stop a running delegation by `handle` or `id` (optional `reason`), through the same registry control the fleet browser's `x` key uses; the run settles as interrupted with its partial output kept; live `renderCall`/`renderResult` |

- **Commands:** `/roster`; one command per agent file. Session-mode `/leader` toggles the persona. Child agents (`/builder`, `/critic`, `/dreamer`, `/explorer`, `/librarian` + alias `/research`, `/looker`, `/reviewer`) delegate the argument text, wait for that session's running delegations to quiesce (10-min cap), and inject the result as a follow-up user message
- **Hooks:** `session_start`: record session id; recover past delegations store-first from the beacon store (the project logs dir's log scan is the legacy fallback for pre-store runs); `agent_settled`: the first settle starts the stale-scratch retention sweep (`fsutil.pruneScratch`), off the session-start path
- **Env:** `TORUS_DELEGATE_BACKGROUND=0` forces blocking even when a call passes `background: true` (config: `roster.delegateBackground`)
- **Interactions:** heavy consumer of the shared registry; memory's dream/reflect and team's fanout/chain call `runDelegation()`; prompts, ui, notify, browser, and fleet all consume its state

#### Delegation mechanics

Frontmatter is the agent definition. Each delegation spawns the pinned engine as a child (RPC mode with JSON-mode fallback). The child carries the in-session chain walker ([`model-fallback`](#model-fallback)), so a failed turn falls to the next chain model inside the same session, transcript and context intact; roster's own walk is the outer net for a child that still settles with dead work, and it resumes after the model the child's walker already reached instead of respawning the legs the child tried. Every rejected candidate sits out a 5-minute no-work cooldown (session-scoped in-memory memo, per engine process, shared with team-member bootstraps and ambient titling through the same chain resolver), so later delegations start below the dead head instead of paying the same failed attempt again, unless the cooldown covers the whole chain and the plain availability list survives. Emits `torus.delegation-start` / `torus.delegation-result` transcript messages, streams per-turn snapshots into the shared registry, and supports mid-run stop (`x`) and steer (`s`).

Start markers reach the parent model's context (custom messages convert to user messages), so memory's background delegations pass neutral `announce` text instead of the task preview: a dreamer-directed task ("You are reflecting…") would read there as an instruction. `torus_delegate` passes `announce: false`: the tool block is that call's transcript surface (live `onUpdate` plus the fleet strip, and call/result lines are mouse regions opening the fleet), so no deferred start marker lands next to the result at completion. Its result details carry `turns`, `usage`, and `delegationId` for the renderer.

`model` takes `primary`/`fast` (chain shorthands, resolved to the chain's first credentialed candidate outside the no-work cooldown) or an exact available id; naming a model explicitly is a deliberate bypass of that cooldown. It is validated pre-flight: invalid values reject naming the valid candidates, with no spawn. The walk falls back down the agent's own chain on no-work failures, and every rejection surfaces in the transcript as a fallback note: the `torus_delegate` tool block streams `↻ <model> produced no work (<reason>) — falling back to <next>` while the dead attempt burns (the walk exhausts as `↻ <model> produced no work (<reason>) — chain exhausted`), the completed result trails the run's text with the same notes, and the result details carry `fallbacks` with the rejected model, its exit code, and the engine's error text. A child that fell back in-session shows the same way: `↻ <model> produced no work — child fell back to <model> in-session` when the next model answered, or `child fell back through <model> in-session, falling back to <next>` when roster had to resume after it, with `walkedTo` on the event. When no snapshot arrives during a silent stretch, the live line moves anyway: `(working · turns <n> · <in>→<out> tok)`.

`skills` resolves names and paths against the same set the main window loaded: pi's auto-discovered skills plus the **torus payload package's `pi.skills`** (the `repoRoot()`/`TORUS_ROOT` manifest; the launcher loads it via `--extension <payload-root>`, and delegation children get manifest skills only through this resolver since they spawn with bare extension files). Delegation-cwd manifests are deliberately ignored. Everything under those roots passes path containment; everything else is rejected.

#### Background delegations

`torus_delegate` accepts `background: true`: the run fires and the tool returns at once, so the lead keeps working in the same turn. The result echoes the run's registry id when the call passes a `handle`. Completion arrives as a `torus.delegation-result` wake marker carrying a summary capped at 4000 characters and the log path for the full output.

Delivery rides the wake gate and nothing else: background runs pass `emitResult: false`, so no direct result marker queues as a pi follow-up. An idle session gets the marker straight away; a busy one gets every pending completion batched into one turn at settle. The registry still tracks the run, so the fleet strip and browser show it live; see the wake gate under [Transcript markers and wake-ups](#transcript-markers-and-wake-ups).

`torus_results` is the read-only pickup: with an `id` it returns that record's complete final text plus status, turns, cost, and duration; without one it lists recent records. The list accepts a `status` filter (`running`, `done`, `failed`) to narrow to what is still in flight or what has finished; `id` and `status` are mutually exclusive. The registry keeps only a bounded preview in memory, so the tool reads the full text back from the run's delegation log: a long report arrives whole instead of cut mid-sentence. The list is the pickup path when a start result carried no id.

`torus_steer` is the model-issued counterpart of the operator's `@handle` steer. It takes exactly one of `handle` (the nickname given to the dispatch, with or without the leading `@`) or `id` (exact or a unique prefix, so the 8-character previews in the `torus_results` list address a run), plus the `message`. A handle must name exactly one running delegation: several live runs sharing it is a refusal that lists their id prefixes, and a finished run, an unknown id, or a team member (whose only route is the mailbox) each refuse by name instead of guessing. Delivery goes through the registry control, so the child queues the message for its next model call: it lands after the current turn's tool calls, and the engine's disposition (`queued`, `handled`, or rejected) shows in the fleet view's action feed and the run's log. A run with no live steer channel (an ACP agent, a run still settling, or a child between turns) reports that it is not accepting input; retry mid-turn.

`torus_stop` ends a run through the registry control the fleet browser's `x` key uses. It takes exactly one of `handle` or `id`, resolved and refused exactly like `torus_steer` except that a team member refuses toward the fleet view's `x` or `team_delete`, plus an optional `reason`. The child is killed, the chain walk never retries a stopped run, and the run settles as interrupted with its partial output kept, so `torus_results` reads the work back afterwards. Who stopped it is recorded on the record and in the log tag (`<torus:stop-requested by="lead">`), and the interrupted outcome says so: `stopped from the fleet view` for the operator, `stopped by the lead: <reason>` for the model, with the reason redacted and flattened like a steer message.

`TORUS_DELEGATE_BACKGROUND=0` (config `roster.delegateBackground`, default on) forces every delegation tool back to blocking even when called with `background: true`. The tool result carries a visible note that the run went blocking, ahead of the usual outcome text.

### ACP transport (`extensions/acp`)

A non-entry module: it is not in the `pi.extensions` manifest and registers nothing. It covers external ACP-speaking agents as delegatable children, and torus itself as an ACP agent for editors. roster imports the config readers and the `AcpChild` transport from it, and the serve half is the launcher subcommand `torus acp-agent`.

- **Interactions:** roster's `runDelegation()` dispatches to the `AcpChild` transport (`extensions/acp/index.ts`) when the name resolves in `acp.json`; registry/fleet views show ACP runs like any other delegation. The serve half consumes `RpcChild` (`rpc.ts`), `resolveEngineBin`/`childExtensionArgs` (`engine-child.ts`), and `repoRoot()` (`registry.ts`). Rides with the main session (roster's import plus the launcher subcommand), not part of the child set

#### Consume: external agents as children

`acp.json` under `TORUS_HOME` (default `~/.torus`) declares them; the full shape, entry defaults, malformed-entry behavior, and name-resolution override semantics live in [docs/reference/configuration.md](configuration.md).

One delegation spawns a fresh child speaking Agent Client Protocol v1 (stable) over stdio. Spec pin: github.com/agentclientprotocol/agent-client-protocol, docs/protocol/v1/ (repo formerly zed-industries), accessed 2026-10-09; initialization.mdx blob ea16b093. No `@agentclientprotocol/sdk` dependency: node primitives mirroring `rpc.ts`'s line-buffered stdio handling.

| Wire step | Behavior |
| --- | --- |
| `initialize` | Empty `clientCapabilities` (fs/terminal unsupported, so the agent cannot lean on torus-side capabilities); a response protocolVersion other than 1 fails the run naming it |
| `session/new` | `cwd` = delegation cwd, `mcpServers: []` |
| `session/prompt` | Settles the run (below) |

**No session/load**: every delegation starts a cold session; there is no resume. `agent_message_chunk` updates concatenate into the final text. `tool_call`/`tool_call_update` surface as `→`/`←` activity lines (completed/failed statuses only) and counts. `spec`, `available_commands_update`, `user_message_chunk`, `agent_thought_chunk`, and other variants are ignored.

Permissions are **fail-closed**: an inbound `session/request_permission` is answered with the `cancelled` outcome and a visible `! permission request denied` activity line; torus never auto-approves.

Run settlement: `stopReason` `end_turn` → ok; `cancelled`, `refusal`, `max_tokens`, `max_turn_requests` → settled not-ok naming the stopReason. A JSON-RPC error response, child death, or stdin close before the response → not-ok with a transport error naming the agent. The child is killed after settling.

ACP agents skip model chains entirely (they run their own models): usage/cost fields are best-effort zeros and the registry model label is `acp/<name>`. Skills are rejected pre-flight (engine-agent surface). Mid-run stop (`x`) kills the ACP child; steer is a no-op stub.

#### Serve: torus as an ACP agent

`torus acp-agent` answers the same protocol as the AGENT over stdio so editors (Zed, JetBrains) can drive torus: the launcher intercepts the subcommand before the pi passthrough (serve pattern) and runs `runAcpAgentRole()` from this module; the agent process is the surface (never an engine session), and stdout is protocol-only (logs to stderr). Each `session/new` spawns a fresh headless engine child whose events stream back as `session/update` (`text_delta` → `agent_message_chunk`, tool events → `tool_call`/`tool_call_update`); unimplemented methods (`session/load`, `fs/*`, `terminal/*`) answer `-32601` method-not-found, and stdin EOF or SIGINT/SIGTERM kills all engine children and exits 0. Method table, event mapping, and shutdown semantics live in [the ACP agent section of docs/reference/serve.md](serve.md#acp-agent-torus-acp-agent).

### `prompts`

Builds the system prompt each turn: the active persona's body, the delegation policy (roster list + when to delegate), and any keyword-triggered execution mode.

No tools.

- **Commands:** `/persona-<name>` for every roster agent (one per `agents/*.md`): switch the main session to that persona
- **Shortcuts:** `alt+p` / `alt+shift+p`: cycle personas forward / backward (leader → builder → critic → dreamer → explorer → librarian → looker → reviewer)
- **Hooks:** `session_start`: restore the saved persona and theme; `message_end`: keyword detection on user messages; `before_agent_start`: append persona + policy + memory policy pointer + armed mode to the system prompt
- **Env:** none read here (`persona-theme.ts` reads `TORUS_THEME_DEBUG` for theme debugging)
- **State:** persona persists per session at `$TORUS_STATE_DIR/persona/<session>.json`; orphans whose session is gone age out after 30 days
- **Interactions:** personas (`AGENTS`, `personaModel`), torus-status (statusline refresh), persona-theme (editor border)

Switching persona also switches the session model when the agent's frontmatter pins `model:`; otherwise the session model is untouched.

#### Keyword modes

Typing a keyword in a user message arms a one-shot mode injected into the next turn's system prompt:

| Keyword | Mode |
| --- | --- |
| `deepwork` | Full precision: the outcome is a contract, no scope reduction, no unverified claims |
| `blueprint` | Spec first: survey, write the spec, get approval before any edit |
| `team` | Multi-axis work: orchestrate via `torus_fanout` / `torus_chain` / team tools |

User keywords merge over these defaults via the `keywords` section of the [unified config](configuration.md#the-unified-config-file) (flat word-to-mode-text map):

```json
{ "refactor": "REFACTOR MODE: behavior-preserving changes only; tests must stay green." }
```

### `browser`

The fleet browser: a full-viewport TUI overlay listing live and recent delegations plus running team members.

No tools (internal stub definitions exist only to render torus tool calls in replayed transcripts).

- **Commands:** `/torus`: open the browser overlay
- **Shortcuts:** `alt+t`: open the browser
- **Hooks:** `session_start`: publishes the `FLEET_OPENER` global that notify's clickable rows invoke
- **Env:** none
- **Interactions:** registry (delegation records), transcript (replay source), theme-kit

List view: status/model/turns/tokens per run. Detail view: the live action feed, or the full session transcript once done (replays real tool-call components). Scrolling, follow mode, mouse wheel in both TUI modes (raw SGR takeover in regular; host-dispatched `handleMouse` events in fullscreen, where list rows are also clickable), stop (`x`), steer (`s`). Esc backs detail→list only when the list was visited; a strip-click-opened detail returns straight to the TUI.

### `comment-checker`

Comment discipline gate: challenges every comment the model adds in edit and write calls.

No tools or commands.

- **Hooks:** `tool_call`: capture added lines; `tool_result`: append the challenge
- **Env:** `TORUS_COMMENT_CHECKER=0` disables; `TORUS_COMMENT_CHECKER_PROMPT` overrides the challenge text

Captures added lines from edit/write tool calls, detects line comments/docstrings by file extension, and appends a mandatory challenge to the matching tool result. The challenge requires the model to justify or remove each comment.

### `hashline`

Anchored editing: read outputs carry per-line anchors, and edits address lines by those anchors.

| Tool | Purpose |
|---|---|
| `hashline_edit` | Batch edits by anchor: replace/append/prepend ops, ranges, EOF/BOF insertion, delete, rename, opt-in `rebase` |

- **Hooks:** `tool_result`: rewrite read outputs so every line carries a `{line}#{hash}|` anchor; append anchor-void notices to native `edit`/`write` and write-looking bash results
- **Env:** `TORUS_HASHLINE=0` disables; `TORUS_FMT_CMD` = formatter command run after successful edits
- **Interactions:** guards' write-overwrite block and recovery guidance point here by name

`hashline_edit` applies batch edits with staleness detection: a hash mismatch self-heals by classifying each bad anchor (moved to a unique line, ambiguous, or not from this file) and reporting current anchors, or remaps moved lines via the opt-in `rebase` flag. Reversed `pos`/`end` auto-swaps, a missing `op` is inferred, and inserts anchor at `pos` or `end`. `lines` is required on every op; `null`/`[]` with replace deletes the range. Read anchors always carry true file line numbers (offset reads number from their offset; the read tool's continuation notices stay bare), a uniform indent base is restored and flagged, and success returns per-edit regions plus a full-file anchor map in final line coordinates. Successful native `edit`/`write` results and bash results whose command plausibly writes files carry an anchor-void notice so stale anchors are not reused. Its header renders the target through pathmask's `maskPath`, so editing a spec or ledger under the state dir shows `$TORUS_STATE_DIR/work/…` instead of the dashed project key.

### `pathmask`

Masked paths in built-in tool headers: every built-in tool (`read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`, `powershell` on Windows) and `hashline_edit` renders its paths through a display-only shortener instead of the raw absolute path, and nothing else about the engine's presentation changes.

- **Hooks:** re-registers the built-in `read`/`write`/`bash`/`grep`/`find`/`ls` tools (plus `powershell` on Windows) with a `renderCall` that runs the engine's own renderer and then masks the printable text of the header it built; `edit` overrides both slots the same way, because its result renderer rebuilds the header when the row settles; results otherwise keep the engine's renderers; `hashline_edit` carries its own masked header in the hashline extension
- **Env:** `TORUS_PATHMASK=0` disables (config: `pathmask.enabled`)

`maskText` (in `extensions/fsutil.ts`) replaces each display root wherever it appears as a path prefix, in its absolute form or in the `~`-shortened form the engine's headers print: this project's worktree root becomes `$TORUS_WORKTREE/<branch>`, then `displayPath`'s rules apply (`$TORUS_SCRATCH_DIR/…`, `$TORUS_STATE_DIR/…`, `$TORUS_HOME/…`, all exported and copy-pasteable), and any other path under the OS home shortens to `~/…` (`cd <state>/work && …` reads `cd $TORUS_STATE_DIR/work && …`). Names that merely share a prefix stay intact, and paths outside those roots pass through unchanged. Masking touches only the printable text between terminal sequences, so the engine's own styling passes through byte for byte: title colors, read's `:line-range` and its compact skill and docs forms, OSC 8 hyperlinks (their href keeps the real file), the write streaming preview (the file's own content keeps real paths), and the shell row timer. Model-facing tool results keep real paths, and `$TORUS_WORKTREE` is a display pseudo-var (not exported), so masked output is never fed back to the model. `hashline_edit` renders its single target through `maskPath`, the whole-path form of the same rules.

### `toolchain`

Puts the toolchains a repository's `.tool-versions` declares on the `bash` tool's `PATH` for the session, points the package-manager caches at the torus home, installs the toolchains still missing after the first resolution from the seed's pinned plugin sources, and reports what is still missing once per session. Off by default; registering it with the knob off adds nothing.

| Tool | Purpose |
|---|---|
| `bash` | Re-registered through the shared `bash-spawn` module (never a second registration): the spawn hook leads `PATH` with the resolved toolchain directories at every spawn; with `pathmask` on (the pinned manifest order), the tool also carries pathmask's masked `renderCall` |

- **Hooks:** `session_start` starts the resolution as a memoized promise: resolve, link every plugin source under the seed dir's `plugins/` into the data dir (existing entries left alone), then one install pass over the tools still `missing`, each through `asdf install <plugin> <version>` with `ASDF_DATA_DIR`, `GIT_TERMINAL_PROMPT=0`, and `CI=1` in its environment under a fifteen-minute timeout, and only when the tool's asdf plugin has a source under the data dir (a plugin the image does not pin is reported by name, never fetched), then a fresh resolve on the same input; `tool_call` awaits the same memoized promise before the session's first bash call, so the pass runs once per session and a second await never re-runs it; a resolution with toolchains still missing after the pass produces one `ui.notify` warning naming each asdf plugin and version, once per session (none produces no warning)
- **Env:** `TORUS_TOOLCHAIN=0` disables; any other set value (including `1`) enables (config: `toolchain.enabled`). When on, the cache variables `ASDF_DATA_DIR` (`<torus home>/asdf` unless already set), `GOPATH`, `GOMODCACHE`, `GOCACHE`, and `npm_config_cache` are added to `process.env` only where unset, so delegated children inherit them through the engine-child env spread and the sandbox's install-cache widening reads them unchanged; the spawn hook's `PATH` change reaches only bash commands, never a child's own `process.env.PATH`
- **Interactions:** the resolution reads the nearest `.tool-versions` (then the torus home's), the data dir from `ASDF_DATA_DIR` or `<torus home>/asdf`, and the seed dir `~/.asdf`; each plugin's `list-bin-paths` hook runs when present, and an install runs the plugin's own hook code already linked under the data dir: the extension's asdf spawns pass through neither the automode judgment nor the sandbox extension, which judge tool calls only. The `bash` registration goes through `extensions/bash-spawn.ts`, shared with `pathmask`: the first registration wins and the hook consults the contributors live at every spawn, so the composition holds in both orders (a custom composition loading `toolchain` first registers a `bash` tool without pathmask's `renderCall`; that configuration is not shipped). `/doctor` reports the `toolchain` check beside `ast-grep`: ok when `asdf` is on the `PATH`, with the effective data dir (`ASDF_DATA_DIR` or `<torus home>/asdf`) as its detail

### `interactive`

PTY-backed interactive command execution via `script -qec`.

| Tool | Purpose |
|---|---|
| `interactive_bash` | Run a command that needs interaction: password prompts, REPLs, package-manager confirmations |

- **Hooks:** `session_shutdown`: kill live children
- **Env:** `TORUS_INTERACTIVE=0` disables; under the `ci` trust profile (`TORUS_AUTOMODE_PROFILE=ci`) the tool is not registered at all, because it runs commands outside the automode judgment and the sandbox (full profile behavior in [the environment-variables table](configuration.md#knob-sections-and-environment-variables))

In the TUI the child streams into a bottom dialog that replaces the chat editor; typing is forwarded to the child (takeover), with keys the terminal reports through the Kitty keyboard protocol (Escape, `ctrl+key`, `alt+key` on Ghostty or kitty) re-encoded in legacy xterm bytes so they still reach the child's prompt, and `ctrl-]` detaches. When the child exits, the overlay holds the final frame briefly and any key closes it early. The captured stream is interpreted by a headless xterm emulator (`@xterm/headless`), so cursor-motion redraws (apt progress bars, survey prompt repaints, spinner rewrites) collapse to their final text and escape sequences split across chunks still parse. The PTY carries the session's winsize, and children run with `NO_COLOR=1` so prompt frameworks (gh, bubbletea, survey) do not interrogate the terminal: such queries cannot be answered through the pipes and stall device flows like `gh auth login --web`. Headless contexts run to completion synchronously and read the same emulator. Line-oriented programs render correctly; full-screen apps (vim/htop) do not, so use plain bash for those.

### `vision`

Lets image-capable models see images.

| Tool | Purpose |
|---|---|
| `look_at` | Load 1–3 local image files (png/jpg/jpeg/webp/gif, ≤4 MB each) into the conversation as base64 image blocks with a goal annotation |

The tool checks the active model's input modalities before attaching (the same signal the engine's own image handling uses): a model without image input would silently drop the attachments, so `look_at` refuses with an error result naming the `looker` agent as the route instead. Zero successful attachments is an error too, so partial failures never read as success.

- **Interactions:** the `looker` roster agent is the designated consumer

### `guards`

Context hygiene and error recovery around tool calls.

No tools or commands.

- **Hooks:** `tool_call`: blocks; `tool_result`: truncation + guidance
- **Env:** `TORUS_GUARDS=0` disables everything; `TORUS_MAX_TOOL_OUTPUT` (default 16000) tunes the cap; bypass mode skips registration entirely along with every other guard
- **Interactions:** `extensions/text.ts` exports `truncateText` (used by astgrep and guards); documented in AGENTS.md conventions

| Guard | Behavior |
| --- | --- |
| Output truncation | Truncates oversized tool outputs |
| Bare dumps | Blocks bare `cat`/`head`/`tail`/`less`/`more` of absolute file paths; redirects to the read tool |
| Full-file rewrites | Blocks near-identical full-file rewrites via write; redirects to `hashline_edit`/edit |
| Memory-store bash | Blocks bash mutations of the torus memory store (mutating git verbs, `--no-verify`, redirects, file writes); redirects to `torus_remember`/`torus_forget`/`/reflect` |
| Team mailboxes | Blocks truncating or deleting bash writes against team mailbox files; `>>` delivery, appending tee, and reads stay open |
| Foreign state keys | Blocks bash and write-tool writes that would create or mutate a hand-derived twin of this project's state key (dots dashed); `$TORUS_STATE_DIR` paths, reads, `rm`, and moves out of a twin stay open |
| Retry guidance | Appends structured retry guidance to failed edit results and JSON parse failures |

### `sandbox`

Opt-in per-command isolation for agent bash calls, built on srt (`@anthropic-ai/sandbox-runtime`, pinned in `package.json`).

No tools or commands.

- **Hooks:** `session_start`: statusline chip `sbx:on`/`sbx:ro`/`sbx:off`/`sbx:down` + trust-dialog ctx capture; `tool_call`: rewrite the bash command (fail-closed blocks); `tool_result`: annotate sandbox violations onto stderr; `session_shutdown`: chip clear + manager reset (kills socat bridges + proxies)
- **Env:** `TORUS_SANDBOX=off|ro|full` (default off; opt in with `TORUS_SANDBOX=full`; `ro`/`read-only` selects the read-only tier; bypass mode never activates the sandbox); `TORUS_SANDBOX_DEFAULT=full|ro` opts the environment into a default-on tier for unset `TORUS_SANDBOX` (the shipped default stays off); `TORUS_SANDBOX_WRITABLE` extra writable roots, colon-separated; `TORUS_SANDBOX_NET_ADD` appends allowed hosts; `TORUS_SANDBOX_NET_ONLY` replaces the allowlist; `TORUS_SANDBOX_READ_DENY` appends read-denied paths (`off`/`0` clears)
- **Read deny list:** in `ro` and `full`, sandboxed bash cannot read the personal directories: `~/Desktop`, `~/Documents`, `~/Downloads`, `~/Movies`, `~/Music`, `~/Pictures` (`~` expands at build time). User and trusted-project policy `readDeny` entries append additively, as do `TORUS_SANDBOX_READ_DENY` colon-separated additions; `off`/`0` clears the whole list (the only removal path). An entry covering the session cwd, tmp, or the scratch root is dropped, so a repo living inside a denied directory keeps working. Reads outside the list stay open: the sandbox confines writes and bash network only.
- **Interactions:** `/doctor` reports mode/deps/state; delegated children confine to their own worktree cwd

#### Boundaries and failure modes

With `TORUS_SANDBOX` in the on or ro family, every bash tool call is rewritten through bwrap (Linux) or Seatbelt (macOS):

| Boundary | Rule |
| --- | --- |
| Writes | Confined to the workspace + `/tmp` + `TORUS_SANDBOX_WRITABLE` extras + the canonical scratch root + git plumbing (the repo's git common dir and the torus worktrees root; linked worktrees share refs/objects with the main repo) |
| Network | Restricted to a curated exact-host allowlist (npm/PyPI/crates/GitHub/Golang proxy hosts; keeps installs and git-over-https working) |
| Read-only tier | Under `ro`, writes are confined to the per-session tmp dir + the scratch root only (no workspace, no `TORUS_SANDBOX_WRITABLE` extras, no policy roots, no git plumbing), all network is denied outright, and install-cache widening never fires |

`interactive_bash` and user `!` commands are never wrapped. Fail-closed: a wrap failure blocks the call with an actionable reason. Missing bwrap/socat or init failure degrades to unsandboxed with a one-time stderr notice (`TORUS_SANDBOX=off` silences); `ro` degrades exactly like `full`, and the chip reads `sbx:down` while degraded. `fs`-only mode is not expressible with srt (network restriction is schema-coupled; `ro` gets its deny-all from a `deniedDomains: ["*"]` catch-all, since an empty allowlist alone is ask-gated rather than denied), and unknown `TORUS_SANDBOX` values fall back to the effective default (`TORUS_SANDBOX_DEFAULT`, else off) with a one-time notice.

Activation pre-creates a per-session private scratch dir under `/tmp` and points the wrapped `TMPDIR` at it, so concurrent sandboxes never share scratch. The writable set also includes the canonical scratch root (`$TORUS_SCRATCH_DIR`, durable agent scratch; see the fsutil rows in [docs/reference/configuration.md](configuration.md)), pre-created at activation so it cannot be dropped from `allowWrite`. With `TORUS_SANDBOX_DEFAULT=full` or `TORUS_SANDBOX_DEFAULT=ro` set in the environment, new sessions start sandboxed at that tier while the shipped default stays off; an explicit `TORUS_SANDBOX=off` still wins.

#### Network trust dialog

The trust-on-denial UX for the allowlist is folded into this extension (the former `approval` extension; config: `approval.enabled`, env: `TORUS_APPROVAL=0`). When a sandboxed command contacts a non-allowlisted host, an interactive dialog offers Allow once / Always allow (this project) / Deny / Custom… (typed `host` or `*.domain` ⇒ allowed this session). "Always" persists to `$TORUS_STATE_DIR/sandbox-hosts.json`, outside the sandbox's writable roots, so the agent cannot self-escalate. It applies live (`updateConfig`) plus in fresh sessions (persisted hosts allow silently).

Headless sessions and delegated children auto-deny: an unlisted host fails in about 12 s with `CONNECT tunnel failed, response 403` and no dialog; dialog timeout 120 s ⇒ deny; in-flight dedup + per-session cache (denies sticky). The `approval` knob section stays user-level only: a checked-in repo must not be able to silence the trust dialog (see [docs/reference/configuration.md](configuration.md)).

#### srt behavior notes

The upstream ledgers live in [docs/contrib/internals.md](../contrib/internals.md).

- **git over SSH:** Pushes and fetches over SSH need the ssh-agent socket, a Unix socket the sandbox blocks; on Linux such sockets cannot be allowlisted by path. Use https remotes with the gh CLI.

#### SSH commit signing relay

Sandboxed `git` cannot reach `ssh-agent` (Unix sockets are blocked; see the srt behavior notes), so ssh-format commit signing fails inside the sandbox unless the opt-in relay is on.

- **Enable:** user-level policy `{"torus":{"sandbox":{"sign":{"relay":true}}}}` in the settings file resolved from `$PI_CODING_AGENT_DIR` (default `~/.pi/agent/settings.json`), or `TORUS_SANDBOX_SIGN=relay`. A trusted project layer may enable it too; `TORUS_SANDBOX_SIGN=off` forces it off.
- **Requires:** an agent on the host (`SSH_AUTH_SOCK`). With the private key in the agent, `user.signingKey` can reference the public key.
- **Mechanics:** wrapped `git` commands carry `GIT_CONFIG_*` env naming a generated wrapper as `gpg.ssh.program` and setting `gpg.format` to `ssh`; whether commits sign at all stays with the user's own `commit.gpgsign`. The wrapper relays the buffer to a host-side watcher that signs with the real agent via `ssh-keygen -Y sign` and returns the detached signature, so key material never enters the sandbox. Relay state lives on the session's private scratch dir and is torn down when the session ends.
- **Tradeoff:** the relay is a signing oracle for sandboxed code, equivalent in exposure to a forwarded agent socket. That is why it is opt-in.
- Push and fetch over SSH remain blocked; https remotes plus the `gh` CLI are the supported path.

### `automode`

LLM-classified bash auto-approval for unattended runs, opt-in via `TORUS_PERMISSION_MODE`. In default mode the extension is inert: no model calls, no prompts, no audit rows. In bypass mode (`TORUS_PERMISSION_MODE=bypass`, set only at launch by `torus --permission-mode bypass`) the whole permission layer is off for the session: this classifier never runs, and the `guards` and `sandbox` extensions never register, nor does the cc-safety-net guard this factory registers (the sandbox's folded-in trust dialog included). Under the `ci` trust profile (`TORUS_AUTOMODE_PROFILE=ci`) bypass is inert: the conflict is warned at startup, every guard still registers, and bash commands are still judged.

The factory also registers the external [`cc-safety-net`](#cc-safety-net-external-package) guard, folded in from the former load-shim entry: same platform gate, same bypass skip, registered ahead of automode's own surface in the order the two manifest entries loaded in. Delegated children never go through it: they load the raw package directly (see the child-set sentence below).

- **Shortcuts:** `alt+m`: cycle the session mode between default and auto (the same switch `/automode` makes; bypass refuses with the restart hint)
- **Commands:** `/automode` prints the effective config (mode and its source, decision model, every rule entry, `environment` and `hardDeny` prose, `classifyAllShell`, cache size, breaker state); `/automode auto` and `/automode default` switch the session mode, clear the cache, reset the breaker, and reload the rules (bypass sessions refuse the switch: bypass is startup-only, so the posture cannot change mid-session); `/automode denied` lists the last ten denials from the audit log; `/automode setup` drafts `environment` entries from the repo's git remotes and `ask` entries from repeated audit denials, then writes them into config.json's `automode` section (interactive sessions only; headless ones print the draft and write nothing); `/automode setup apply <file>` lands a reviewed draft file through the same validated merge, refusing every key except `environment` and `ask` (the `automode-setup` skill drafts such files from git remotes, the audit log, session transcripts, delegation logs, and memory)
- **Hooks:** `tool_call`: judges each bash command in auto mode; `tool_result`: annotates runs that went unjudged
- **Env:** `TORUS_PERMISSION_MODE` (`1`/`on`/`auto` select auto mode; `bypass` disables every permission guard for the session, startup-only and refused from config.json; unset, `0`, `off`, `default` keep the built-in gate; other values fall back to default mode and `/automode` surfaces the warning; the `torus --permission-mode <auto|default|bypass>` launcher flag sets it for the spawned engine session, overriding any pre-set value; with none set, the unified config's top-level `permissionMode` key supplies the default, exactly `"auto"`/`"default"`, anything else warns and is treated as unset); `TORUS_PERMISSION_MODEL=provider/model-id` pins the permission classifier; `TORUS_AUTOMODE_PROFILE=ci` selects the CI trust profile for unattended runs (exactly `ci`, case-sensitive; unset or empty keeps the profile off; any other non-empty value announces a resolution error at startup naming the value and the accepted set, and the session starts with every guard registered; full behavior in [the environment-variables table](configuration.md#knob-sections-and-environment-variables))
- **Statusline:** a `perm:` chip is always on: dim `perm:default`, `perm:auto` while the session is in auto mode (`perm:auto·ask` once the circuit breaker degrades it to asking), red `perm:bypass` for a session running without permission guards; `/automode auto|default` and `alt+m` repaint it
- **Interactions:** rules live in the `automode` section of the [unified config](configuration.md#the-unified-config-file) and nowhere else (`allow`/`ask`/`deny` prefix patterns; `environment` and `hardDeny` prose arrays that ride into both judge prompts; `softDeny` and `softDenyExceptions` prose arrays for the judge tier below; a `classifyAllShell` boolean that suspends allow rules); a project-level `.torus/config.json` may add `deny` and `ask` entries on top (tightening only, `/automode` status shows the extras); decisions append one JSON line each to `automode.log` under the project state dir (torus home when no project state exists); `sandbox`, `guards`, and cc-safety-net denials still win (the engine blocks on the first block)

The decision pipeline runs in a fixed order:

| Step | Behavior |
| --- | --- |
| Deny rules | Prefix-pattern deny entries block outright, naming the matched rule |
| Baseline floor | Under the `ci` trust profile a baked deny floor blocks `curl`, `wget`, `nc`, `netcat`, `socat`, `ssh`, `scp`, `sftp`, `rsync`, `ftp`, `tftp`, `telnet`, `git push`, and the npm/pnpm/yarn publish commands before user rules are read; user allow entries cannot override it, user deny and ask entries add on top, and non-baseline commands flow through the rules and judge unchanged |
| Critical floor | `sudo`/`su`, recursive forced `rm` on root or home paths, force pushes, and recursive `chmod`/`chown` on root paths judge with the class riding into the prompt as a boundary; no allow-rule, fast-path, or cache shortcut applies, an ask rule or tripped breaker still asks, and an unreachable judge restores the ask instead of running unjudged. Command substitution is judged like any other command (the model reads the full text, sub-shells included) |
| Ask rules | Ask-rule matches open the approval dialog |
| Allow rules | Matching allow entries pass without a model call |
| Circuit breaker | Three consecutive decision-model denies switch the session to asking for everything |
| Fast path | Read-only commands (`ls`, `git status`, version probes, plain `find`) pass without a model call |
| Cache | "Always allow (this session)" approvals replay without asking again |
| Decision model | Classifier verdict with confidence; low confidence demotes to ask; both model paths failing fails open |

Without a pin, the judge takes the first available decision model, then the fast chain's first authed chat model, then the session model. Radius ships decision models and the other built-in chain providers ship none, so a Radius login moves the default judge from a GLM chat model to a Radius decision model, and each judgment spends that account's credit. Set `TORUS_PERMISSION_MODEL` to keep a model of your choice.

Interactive sessions ask through a three-way dialog (Allow once / Always allow (this session) / Deny) that shows the answer's durability and falls back to deny on esc or after the shared two-minute timeout. Headless sessions block instead, with a reason naming the env to rerun with. A fail-open run passes the command, and its tool result carries an `[automode]` annotation saying it ran unjudged. Under the `ci` trust profile a fail-open candidate blocks instead of running, with the reason naming the judge failure; the audit row keeps its fail-open source with a deny verdict. Broad allow entries (`*` or empty prefixes) match nothing under the prefix-pattern rules; loading warns and ignores them.

The judge prompts carry rule prose in a fixed tier order: environment context, soft boundaries (`softDeny`), soft-boundary exceptions (`softDenyExceptions`), absolute boundaries (`hardDeny`), then the recent user intent window quoted as data. A softDeny entry denies unless cleared: a matching `softDenyExceptions` entry clears it for that command, and so does an intent line, but only one that directly and specifically describes the exact command; a general request such as "clean up the repo" clears nothing. The intent window buffers the user's own message lines since the last approval dialog, deny, or `/automode` mode toggle, bounded to the newest lines (five rendered, 2000 characters of content). softDeny and its exceptions are judge prose only: no deterministic rule consumes them.

### `doctor`

One-command health check.

- **Commands:** `/doctor`: engine pin drift vs the `package.json` pin, provider auth (`auth.json`), default provider, MCP wiring, LSP binary, `sg` (ast-grep), the asdf toolchain (its effective data dir), tmux, git identity (as a commit would carry it), GitHub readiness (`gh` at the tracker's floor, then `gh auth status`), torus home writability (honoring `TORUS_HOME`), sandbox state, and platform support decisions; each check reports ok/warn/fail

No tools or hooks.

- **Interactions:** dynamic-imports `engine-child` + `registry`. Not loaded into children

### `setup`

One-command repository readiness check for the torus workflow.

- **Commands:** `/setup`: reports whether the repository is ready for the workflow. The subject is `torus setup: <repo>`, named after the work-tree directory. The header is `<subject> — <n> checks: <f> fail, <w> warn`. Each check then prints one line, `<glyph> <name>: <detail>`. A line that is not ok ends with `(next: <remedy>; owner: <who>)`. The owner is `this command`, `the session`, or `you`. The command reads every file from the work-tree root, so a session in a subdirectory reports the repository. The table below lists each line, its states, its remedy, and its owner. In an interactive session, one dialog follows the report: `torus setup: choose what to do`. The dialog offers `Apply: <writes>` while the command has something to write. It offers `Draft docs/SCOPE.md` while `docs/SCOPE.md` is missing. It offers `Hand the rest to the session` while a session-owned line is not ok. It always offers `Done`. `Apply` runs the writes it names behind that one confirmation. It runs `tracker init`, which ensures the label vocabulary and writes the pointer when the repository lacks it. Running it again changes nothing. It appends the `@docs/agents/tracker.md` reference to an existing `AGENTS.md`. It does not create the file, rewrite content, or add a blank line. When the pointer is missing, it skips the reference and prints a line. It writes `.github/PULL_REQUEST_TEMPLATE.md` from the `git-ops` pull request shape when the check warns; an existing template stays byte-identical. `Draft docs/SCOPE.md` asks for one paragraph, shows the draft in an editor, and writes the edited text once. An existing `docs/SCOPE.md` stays as it is. `Hand the rest to the session` sends one message. The message lists each session-owned line that is not ok with its remedy. It asks the session to run the named skill or command and then have `/setup` rerun. After a write, the command reports again. A rerun offers no command-owned write once the command-owned lines read ok. It leaves every other line unchanged. Headless sessions (`torus auto`, RPC, serve) get the report plus the line `rerun in an interactive session to write`. The command writes nothing there.

No tools or hooks.

- **Interactions:** dynamic-imports `tracker/cli.ts` for `init`. Not loaded into children

The check lines, in report order, with the meaning of each state:

| Check line | ok | warn | fail | Remedy | Owner |
| --- | --- | --- | --- | --- | --- |
| `repository` | Names the work tree and its root | none | `not a git repository`: the command ends with this line | none | none: nothing to configure |
| `tracker` | Names the backend: github with `owner/repo`, local, or off | none | `tracker.kind` is github without a GitHub origin; or the kind is not github, local, or off | Point origin at GitHub or set the kind to local; set the kind to github, local, or off | you |
| `tracker pointer` | `docs/agents/tracker.md` is present, or `off: no pointer needed` | none | The pointer is missing: agents find no backend or vocabulary | `tracker init` | this command |
| `gh` (github backend only) | Names the version; gh is authenticated | none | gh is not on `PATH`; gh is older than the tracker requires; gh is not authenticated | Install gh; upgrade gh; `gh auth login` | you |
| `pr template` (github backend only) | `.github/PULL_REQUEST_TEMPLATE.md` is present | Missing: pull request bodies fall back to the agent's shape | none | Create the default PR template | this command |
| `AGENTS.md` | References `@docs/agents/tracker.md`, or `off: nothing to reference` | Present, without the reference | Absent: sessions load no repository instructions | warn: append the reference; fail: create the file with the `agents-md` skill | warn: this command; fail: the session |
| `scope bar` | `docs/SCOPE.md` is present | Missing: issue triage falls back to the README's scope | none | Draft `docs/SCOPE.md` | this command |
| `project files` | Names which of `GLOSSARY.md`, `docs/adr/`, and `.torus/config.json` are present | none | none | none: `torus-domain-modeling` creates them when a term or a decision needs them | none |
| `lsp config` | `.pi/lsp-client.json` is present | Absent | none | `torus-lsp-setup` | the session |
| `automode rules` | Counts the rules in the user config | The config has no automode section; or the section is malformed | none | No section: `/automode setup`; malformed: fix the user config | No section: the session; malformed: you |

### `astgrep`

Structural (AST) code search and rewrite through the `sg` binary; patterns with `$VARS` metavariables survive formatting drift.

| Tool | Purpose |
|---|---|
| `torus_astgrep` | Structural search or rewrite (pattern, language, paths, rewrite) |

- **Interactions:** `/doctor` reports the binary; imports `truncateText` from `extensions/text.ts`

Graceful error when `sg` is missing.

### `sessions`

Full-text search *inside* historical pi session transcripts, not filenames.

| Tool | Purpose |
|---|---|
| `torus_sessions` | Search transcript contents (query, limit, scope); returns session id, date, project dir, and a match snippet per hit |

- **Interactions:** `findSessionFile(sessionId)` export resolves a session's transcript path (memory's idle reflection uses it to feed the current session's own activity)
- **Scopes:** `scope` narrows the roots searched. `torus` scans only engine-spawned child transcripts (delegations, team members, RPC/ACP children, reflector runs) under `<state dir>/child-sessions`, `interactive` only pi's default tree, and `all` (the default) scans both, default tree first

Default root `~/.pi/agent/sessions`. Resume via pi's `/resume` or `pi --session-id <id>`.

### `monitor`

Periodic command watcher and one-shot background commands: `torus_monitor` runs a shell command on an interval, hashes its output, and desktop-notifies + stops when the output changes or the command fails; `torus_bg` runs a command once to completion in the background and wakes the session when it exits.

| Tool | Purpose |
| --- | --- |
| `torus_monitor` | Start a monitor (name, command, intervalSec ≥ 5, stopOn) |
| `torus_monitor_stop` | Stop one monitor (name) |
| `torus_bg` | Run a command once in the background (name, command, cwd, timeoutSec); the exit marker wakes the session |
| `torus_bg_stop` | Stop one background task (name; SIGTERM, SIGKILL after 2s) |

- **Hooks:** `session_start`: paint the count chips; `session_shutdown`: stop all
- **Env:** `TORUS_MONITOR=0` disables monitors, `TORUS_BG=0` background tasks; under the `ci` trust profile (`TORUS_AUTOMODE_PROFILE=ci`) the tools are not registered at all, because they run model-supplied commands outside the automode judgment and the sandbox (full profile behavior in [the environment-variables table](configuration.md#knob-sections-and-environment-variables))

Monitors stop on `stopOn: change` (output hash changed) or `stopOn: fail` (command failed); a check that runs longer than 30s is killed, so a monitor is a watcher, never a host. History lands in `$TORUS_STATE_DIR/monitors/<name>.log`; at most 5 concurrent monitors (oldest evicted). When a monitor fires, a `torus.monitor-fired` transcript notification also lands in the session (name, reason, exit code, output tail; rendered like the fleet markers) and wakes the model through the wake gate: an idle session gets the marker straight away, a mid-run one holds it so the fire joins the single settle flush instead of trickling out of the follow-up queue one turn apiece. Waiting on a monitor therefore means ending the turn rather than waiting in it: the gate holds the marker while a run is active, so in-turn sleeping or re-polling can never observe the fire. The arm-time tool result and the tool description both steer the model there.

Background tasks are the long-running sibling: any duration (no 30s ceiling), `bash -c` under the engine, output appended to `$TORUS_STATE_DIR/bg/<name>.log`, and a `torus.bg-exit` marker on close (name, exit code, duration, tail; rendered like the fleet markers) delivered through the same wake gate, plus a desktop toast. Optional `timeoutSec` SIGTERMs past the deadline and SIGKILLs 2s later; `torus_bg_stop` uses the same escalation and the wake reports the task as stopped. At most 5 tasks; a running name refuses re-use until it closes; tasks die with the session (the log survives). Use them instead of `nohup`/`&` in bash for anything the bash timeout would cut.

Two statusline chips count what is live, in the worktree chip's warning color and cleared at zero: `torus:monitor` renders `mon:N` and `torus:bg` renders `bg:N`. A monitor counts from `torus_monitor` until it fires or `torus_monitor_stop`; a task counts from spawn until it closes, so a stopped task still counts through its kill grace window.

### `fleet`

The ambient fleet strip: a single pinned line above the input box. An accent `◆ fleet N` count chip, then one compact segment per running entity (slot number, spinner, entity-colored name, age), then a `+N` overflow chip and the accent `alt+t all` affordance; model, tokens, and cost live in the fleet browser. Renders nothing when idle.

No tools or commands.

- **Shortcuts:** `alt+1`..`alt+9`: open the fleet browser directly in the Nth running agent's detail view
- **Hooks:** `session_start`: install the `torus-fleet` widget
- **Interactions:** `registry.ts` + `theme-kit.ts` (shared presentation kit also used by browser, notify, roster); opens the browser overlay via the shared `FLEET_OPENER` slot (the same path notify's clickable transcript lines use)

Segments are ordered oldest-delegation-first and their numbers match the `alt+N` shortcuts; idle team members rest on a dim dot and show `idle` in place of their age, which counts active time only, so the clock pauses over idle spells. Every chip is click-routed in the footer-button style (hover-bolds, accent for the count chip and all-hint): a segment opens that run's detail, the count chip, `+N`, and `alt+t all` open the fleet list. Clicks land only under fullscreen TUI mode: pi's regular inline mode enables no mouse reporting at all. Up to 4 segments fit before the rest fold into `+N`.

### `team`

Multi-agent orchestration: parallel fan-out, sequential chains, and persistent teams with long-lived members.

| Tool | Purpose |
| --- | --- |
| `torus_fanout` | 2–8 parallel delegations (per-run `model` override, `background` accepted) |
| `torus_chain` | 2–6 sequential steps, each fed the prior output, bounded to 4k chars (per-step `model` override, `background` accepted) |
| `team_create` | Create a persistent team (1–8 members); accepts `selfClaim`, `memberMail` |
| `team_status` | Team state, orphaned tasks, stale tasks |
| `team_msg` | Message a member or `*` |
| `team_task_create` | Add a task (optional `dependsOn`) |
| `team_task_list` | List tasks (blocked tasks tagged `[blocked by …]`) |
| `team_task_update` | pending/in_progress/completed/deleted + reassign; `in_progress` refused while dependencies are unmet |
| `team_delete` | Graceful shutdown; keeps logs + mailboxes |
| `team_respawn` | Revive stopped members from spec |

- **Env:** `TORUS_TEAM_NOTIFY=0` disables the wake-up marker; `TORUS_TASK_STALE_MIN=<minutes>` sets the stale-task threshold (default 30; invalid values fall back to 30)
- **Interactions:** `team-runtime.ts` (spawn/mailbox/tasks), registry (team records → fleet/browser visibility)

#### Fan-out and chains

`torus_fanout` and `torus_chain` are thin wrappers over roster's `runDelegation`. Fan-out combines its start markers into one for the batch, and coalesces result markers: completions within a 5s window merge into one combined `torus.delegation-result` listing every run id, flushing early once the whole batch settles.

Before spawning, fan-out resolves each run's start model and prepends a concurrency warning to the result when running delegations plus the batch would exceed a model's cap (see the providers extension's concurrency caps); the live status line carries a short `⚠ concurrency cap exceeded` tag. Chains are sequential and skip the check.

Both tools also take `background: true`, under the same `TORUS_DELEGATE_BACKGROUND=0` switch and wake-gate delivery as `torus_delegate`. A background fan-out fires every run and queues one wake entry per completion, skipping the combined-marker coalescing above. A background chain wraps the whole sequential walk in one entry that lands on the final outcome, not one per step.

#### Persistent teams

Persistent teams spawn long-lived RPC-mode engine members with per-member file mailboxes (inbox/outbox), a shared locked tasklist (`tasks.json`), and a team spec on disk under the project store (`state/--<project>--/teams/<id>/team.json`, stamped with the creating project). A global id→project index (`$TORUS_HOME/teams.json`) lets member children and explicit ids resolve teams from any cwd; default team resolution stays project-scoped. Members sign hand-written inbox appends with a `[FROM <name>]` header line. The supervisor logs a one-line receipt for every delivered message, naming the sender and byte count, never the content. An inbox that shrinks logs one warning and delivers no stale bytes.

A supervisor loop drives mail-driven cycles, model-chain fallback, and outbox delta logging. A member turn slower than 10 minutes keeps waiting: timeout is never treated as engine death. Teams rehydrate from disk on the restarted parent's first team read rather than at startup, and rehydrated log-only records defer to live run beacons, so a resume never shows a running member as a duplicate ✗ failed row. A member's `model` is validated the way a delegation's per-run override is: `team_create` and `team_respawn` refuse an id outside the available models with the same `Invalid model` text (naming the member) before any record is written or member spawned, and a member's candidate list never leads with an id that no longer resolves.

Task dependencies: tasks may declare `dependsOn` (prerequisite task ids). Create rejects unknown ids, self-references, and cycles naming the chain. A task with an unmet existing dependency is blocked: `team_status` lists what it waits on, and claiming it is refused naming the blockers. Unknown dependency ids never block (they cannot complete, so create-time validation is the gate). Completing a task delivers a note to each newly unblocked, assigned dependent's inbox, from the reserved sender `tasklist`.

`team_status` surfaces two problem states (read-only; no timers, no auto-reap):

| State | Definition | Handling |
| --- | --- | --- |
| Orphaned | In-progress rows whose member has stopped | Crashed members never leave work lingering invisible; `team_task_update` reassigns or completes it |
| Stale | An in-progress row under an idle (not stopped, not working; stopped stays the orphan case, never both) member whose tasklist clock (`updatedAt`) has not moved for more than `TORUS_TASK_STALE_MIN` minutes | Renders a read-only `stale:` line naming the elapsed minutes and the nudge (`team_msg`) or release (`team-task`/`team_task_update`) path |

#### Transcript markers and wake-ups

Member lifecycle reaches the parent transcript. Spawning emits one combined `torus.delegation-start` for the batch. Stop/crash emits `torus.delegation-result`, and `team_delete` suppresses the per-member markers and toasts, emitting one combined result marker and one desktop toast for the batch. Each member is onboarded into the delegation registry: delegation log, run beacon, and fleet-overlay stop/steer, with the registry controls bridged onto the team mailbox/control slots.

All delegation/team markers are sent with `triggerTurn: false` (the engine's flag for whether a transcript message starts a model turn): they append at the turn boundary in order instead of being steered into the model's mid-run context. Live start feedback rides the tool `onUpdate` and the fleet strip. The wake-up marker is the deliberate exception (`triggerTurn: true`).

Wake-ups are per member. When a member goes idle (or stops non-deliberately) while holding an unread outbox report (bootstrap "ready" handshakes don't count), its episode queues. All pending episodes flush as ONE combined `torus.team-wake` marker per team after a 10s coalescing window, rendered like the fleet markers; a member back to working before the flush defers to its next episode. The marker quotes each member's newest outbox tail and starts a run in an idle session: a queued user follow-up alone would strand pending episodes when the prior turn was interrupted. `TORUS_TEAM_NOTIFY=0` disables it.

Why the window: members finishing close together flush as one team marker instead of one each. Delivery is guarded by the wake gate: pi's follow-up queue drains one run per queued marker, so a wake flushed while the lead is mid-run is held in torus and the whole backlog (team wakes, monitor fires, and background delegation completions alike) leaves as one `torus.wake-batch` marker when the run settles, single-entry flushes keeping their own marker type. Markers already handed to pi cannot be un-queued, which is what let a deleted team keep waking a session one stale notification at a time; `team_delete` now drops held wakes before they are ever delivered.

#### Member task self-claim (opt-in, default off)

`team_create` accepts `selfClaim` (persisted on the team spec). When on, each member's objective gains exactly one sentence teaching the claim protocol: members run `node runtime/bin/team-task.mjs <subcommand>` from the torus checkout root. Subcommands: `list <teamId>`, `claim <teamId> --as <name>`, `complete <teamId> <taskId> --as <name> [--force]`, `release <teamId> <taskId> --as <name>`; JSON-line output, exit 0 success / 1 refusal.

Members load no team tools, so that CLI, invoked via their bash, is their only structured path to the tasklist. The CLI is a second writer family over `tasks.json` and routes every write through the same directory-lock + mtime-CAS `updateTasksFile` as the lead's tools, so simultaneous claims cannot both win (the first pending, unassigned, unblocked task by id order is claimed, conditions re-checked inside the lock). `complete`/`release` verify the caller is the assignee (`--force` overrides `complete`). Default-off teams are unchanged: no sentence, byte-identical team spec.

#### Member mail (opt-in, default off)

`team_create` accepts `memberMail` (persisted on the team spec). When on, each member's objective gains one sentence teaching the send subcommand. The sentence lands after any self-claim sentence and names the checkout-root invocation.

Subcommands: `send <teamId> --as <name> --to <member> <text>` and `members <teamId>`; JSON-line output, exit 0 success / 1 refusal. Members name themselves with `--as`, so mail arrives attributed.

`send` routes through `deliverMemberMail`, which refuses reserved senders (`lead`, `tasklist`), unknown members, self-sends, and empty text. The `members` subcommand emits one line per member with name and agent; an unknown team refuses. Default-off teams are unchanged: no sentence, byte-identical team spec.

### `handles`

The @-mention surface: handles become addresses in the main input box, not labels for fleet views.

- **Hooks:** `input` intercepts a leading `@handle <message>` and routes it; `session_start` installs the editor completion provider and stashes the theme; a markdown transformer colors mentions in rendered prose
- **Interactions:** registry (running delegations, team records), `team-runtime.ts` (`deliverMail`), `theme-kit.ts` (`entityColor`)

Typing `@handle <message>` steers the named running delegation through the same registry control the fleet browser's `s` key and the model's `torus_steer` tool use; a run that cannot take input reports that instead of guessing. `@name <text>` to a team member appends to the member's inbox as `lead`, the same path `team_msg` uses, and the supervisor's inbox poll picks it up within seconds. The member's own registry record is never steered directly: a second prompt stream would race the supervisor's cycle, so the mailbox is the sanctioned path. A bare `@handle` prints the target's status line. A mention matching nothing falls through to the normal prompt, so `@path` file attachments keep working; a name matching several targets refuses and lists them.

Tab completion: while the cursor sits in an `@token`, live targets are offered ahead of the built-in file suggestions in one merged menu. Each item carries its route (`steer` vs `mail`), the agent, and the run turn count or member status. Only handles address a run; a handleless delegation stays reachable through the fleet view alone.

Rendered prose colors `@handle` tokens with the same per-entity palette as the strip and browser: assistant and user messages paint, thinking stays dim, and fenced code blocks and inline code stay plain. Colors come from the live target set plus a remembered-names cache, so a mention keeps its color after its run finishes.

### `notify`

Transcript rendering of delegation lifecycle events.

No tools or commands.

- **Hooks:** message renderers ×3 (the two delegation markers + `torus.memory-applied`)
- **Interactions:** registry `FLEET_OPENER`, browser, theme-kit

`torus.delegation-start` / `torus.delegation-result` render as one-line transcript entries ("▶ explore delegated · <preview>", "✓/✗ explore finished · alt+t …"). Both are wrapped in mouse regions that open the fleet browser focused on that delegation, and the `torus_delegate`, `torus_steer`, and `torus_stop` call/result blocks reuse the same wrapper: result lines focus the run via the details `delegationId`; the call line opens the fleet list. The handle (or bare agent name) keeps its fleet entity color in every marker line, matching its strip and browser rows; team-wake member lines color each `@member` the same way. Wake markers route clicks per line: a `✓ … finished` line opens that run's detail, a team-wake episode line opens the member's (falling back to the list when the member has no live run), and monitor lines carry no target. Also renders `torus.memory-applied`, the ✿ dream/reflect summary line emitted by the memory extension after proposals are applied.

Toast summaries render the same numbers through the shared theme-kit formatters: durations zero-padded (`1m 02s`, `1h 00m`) and token counts one-decimal (`180.0k`).

### `memory`

Durable, git-backed memory store at `~/.torus/memory` (entries + `profile.md`, auto-init git repo).

| Tool | Purpose |
| --- | --- |
| `torus_remember` | Add an entry (topic/content/tags/scope: project\|global\|profile/force/pinned); blocks near-duplicate topics unless `force: true` (updates the existing entry in place); profile scope runs the same admission gate, PII screen, and near-duplicate merge as dreamer proposals |
| `torus_recall` | Query the store (query/scope) |
| `torus_memories` | List entries; warns about unparseable ones |
| `torus_forget` | Delete by exact filename; git history keeps it recoverable |

- **Commands:** `/reflect [focus]`: manual distillation; `/profile`: show the user profile
- **Hooks:** `agent_settled`: dream + schedule reflection; `context`: inject memory block; `session_compact`: re-arm injection; `before_agent_start`: contribute a policy pointer (via `prompts`) marking the injected block as observational data that live instructions override. The block itself never rides the system prompt: its lines are unattended, transcript-derived, and must stay in the data channel
- **Env:** `TORUS_REFLECTION=0` disables idle reflection; `TORUS_REFLECT_TURNS=<n>` reflects after N settles since the last reflect (0 = idle-only, default 12); `TORUS_DREAMING=0` disables dream consolidation. One-shot sessions (print and JSON runs) never dream or reflect in the background
- **Interactions:** sessions (transcript location), roster (dream/reflect delegations)

#### Injection order

Injects profile + up to 6 scoped entries into context at each new user prompt (re-evaluated when the latest user message changes; an entry already surfaced this session is never repeated; entries the session itself wrote stay silent until compaction re-arms), in this order:

1. Pinned entries, always first
2. The current session's own entries (marked `[session]`, restored when injection re-arms after compaction)
3. Entries scored relevant to the latest user message (lexical hybrid: whole-query topic match, tag-exact boost, 30-day recency nudge, newest-first tiebreak)
4. Newest entries filling the remaining slots

Tags are sanitized and content is capped (8 KB).

#### Dreams and reflection

Dreams (≥6h interval) and idle reflection (10 min idle or N settles since the last reflect, re-armed after each; fed that session's own transcript and delegation logs) delegate to the read-only `dreamer` agent and apply its validated proposals parent-side: entries capped per run, deletes constrained to bare filenames, profile lines admitted through a null-word/stub gate plus a PII screen (the profile models working behavior; personal-life specifics such as locations, residence, family, health, finances, and purchases are rejected at the write boundary) and merged against near-duplicates instead of appended, and the profile bounded by whole lines. The dreamer role prompt and the `torus_remember` description carry the same no-PII policy for ENTRY bodies; entries get no lexical screen because technical corpora make PII word lists false-positive prone. Failed dreamer delegations are logged to `reflection-error.log`. Both announce with a neutral start marker, never the dreamer-directed task text, and the reflect task opening matches what triggered it (idle vs turn threshold).

Every applied dream/reflect run emits a `torus.memory-applied` transcript line (✿ per-kind counts with entry topics and deleted filenames) so the session sees what changed. Dream scheduling ignores the dreamer's own delegation logs, so dreams cannot self-trigger.

Background dream and reflection skip one-shot sessions. Print and JSON runs (explicit `--print`/`-p`, `--mode json`, or implicit print mode when either stdio stream is redirected) exit when the event loop drains, so a dreamer spawned there either holds the process open for a run nobody watches or dies torn with the dream interval already marked. The gate mirrors the engine's own mode resolution: RPC sessions run until shutdown and the terminal UI until quit, so both stay eligible (`oneshotRun` in `extensions/memory/index.ts`). Manual `/reflect` and memory injection work everywhere.

#### Store versioning

The extension commits as `torus <torus@local>` (any other author in `git log` is an off-path write), its git spawns carry `TORUS_MEMORY_COMMIT=1`, and a store-local pre-commit hook (`core.hooksPath=.githooks`) refuses commits without it: agent-run `git commit` on the store fails.

### `goal`

Per-session standing objective, stored at `$TORUS_STATE_DIR/goal/<session>.json`.

| Tool | Purpose |
|---|---|
| `goal_complete` | Mark the objective complete with evidence (summary) |

- **Commands:** `/goal <text>` (set), `/goal note <text>`, `/goal pause`, `/goal resume`, `/goal off|clear`; bare `/goal` shows status
- **Hooks:** `session_start`: record session id, refresh banner; `context`: inject goal block

Active goals inject into every turn's context (goal + notes + completion instruction) and render the `torus-goal` banner: a full-width row above the editor border (`▶ goal` plus the collapsed objective head while active, `■ goal` dim while paused; nothing when unset or complete, so there is no permanent no-goal row). The head truncates to the terminal width at render; `/goal` shows the full objective.

### `todo`

Session-scoped todo list at `$TORUS_STATE_DIR/todo/<session>.json`.

| Tool | Purpose |
|---|---|
| `torus_todowrite` | Replace the open items (id/content/status/priority, ≤30 items); completed items are kept; merge semantics below |

- **Hooks:** `session_start`: restore chip; `context`: inject todo block

The write merges against the stored list: incoming items match prior ones by id, then by normalized content (paraphrases update instead of duplicating). Completed items omitted from a write are retained while the list has open items; once every stored item is completed the list closes itself, so the next write starts a fresh list (re-including an item by id still carries it across the boundary, and rewriting a stored item back to a live status reopens it). Pending items omitted are removed as intentional, `status: "dropped"` removes an item explicitly, and an empty write clears the list.

Items carry stable ids (`t1`, `t2`, ...). The context block, re-sent every turn as a status snapshot, lists the open items with their status spelled out (`pending`, `in_progress`: the enum the write takes, since a bare glyph has no legend) and collapses completed items to one `completed:` id line, so a write carries the open items only. The tool's text result reads `no change` when a write leaves the list as it was and otherwise echoes the same lines, so a write reads back in the form the next turn shows. Once everything is complete the block collapses to a single closed line.

Every live count (the `todos ● done / total` tool block, the `todo:done/total` statusline chip, the tool's text result, the closed context line) describes the current list only, so a fresh list after a closed one starts at `● 0 / n` however many lists came before it. The same file also keeps session-wide counters: `tracked`, every id ever assigned, and `completedIds`, every id that ever reached completed, banked when a completed item is dropped, omitted at the close boundary, or cleared. They surface only on the `cleared · completed/tracked all-time` line after an empty write.

### `work`

Work-execution state: binds a spec file, a tracker task issue, or [session work](../../GLOSSARY.md) to a session as active work, so execution survives compaction and restarts.

| Tool | Purpose |
| --- | --- |
| `work_start` | Bind active work: exactly one of `spec` (a spec file), `issue` (a tracker task issue), or `session` (this session's own work); any other combination is refused, and the bindings below carry each one's gates. Creates or rebinds (rebinding resumes, elapsed spans runs). Parent sessions only |
| `work_note` | Append a typed ledger row (event: task-done\|verified\|blocked\|wave-gate\|note\|converge, + wave/task/verification/evidence/verifiedBy; lens/verdict/round ride only the verified event) and return the tail. With an explicit `slug` any session appends: slug resolution is exact match, else unique substring match, with ambiguity/miss errors listing candidates so a paraphrased dispatch slug costs at most one retry. Delegated builders journal gotchas this way, and rows carry the writer's session id |
| `work_complete` | Complete the work (summary). The gate is per binding (listed below); on success it records elapsed and stops the per-turn block. Parent sessions only |

- **Hooks:** `context`: inject work block for the newest active binding of the session
- **Interactions:** delegated child engines load the extension but get only `work_note`: `work_start`/`work_complete` skip registration when `TORUS_ENGINE_CHILD=1`, so children can journal into a work ledger but never rebind or complete work

State at `$TORUS_STATE_DIR/work/<slug>.json` (the work↔session binding, status, elapsed); evidence in an append-only `$TORUS_STATE_DIR/work/<slug>.ledger.jsonl`. For a spec binding, progress is never cached: it is parsed live from the spec's column-zero checkbox rows (`- [ ]` / `- [x]` / `- [~]`), so the spec file stays the single source of truth; closed-with-gap rows (`- [~]`) count as done for the gate, are skipped by next-task selection, and are named in the completion report.

`work_start` takes exactly one of three bindings. Each has its own approval, completion gate, and work block, injected into every turn until `work_complete`:

- **Spec binding** (`spec`): absolute path or unique stem/prefix under the project's plans dir (`$TORUS_STATE_DIR/plans`, which holds the spec files). Spec lint gate: refuses a spec that fails the spec grammar (`REFUSED — spec lint: <line>: <message>`, checked before the approval gate). Approval gate: refuses unless the spec carries a column-zero `Approval: <user/date>` line or the recorded escape `Approval: skipped (--yes)`; `assumeApproved` binds an unmarked spec and journals `approval: "assumed"` in the start row (the lint gate still applies). Completion gate: refuses while any column-zero checkbox is open (unchecked, not closed-with-gap) or the spec is missing. The work block carries the spec path, done/total, the spec's frontier, and the ledger tail.
- **Issue binding** (`issue`: a tracker task issue number): claims the open task issue through the tracker backend and snapshots its body and the same spec's other open task issues as the frontier. It refuses when the tracker is off, the number is unknown, or the issue is closed. No approval marker applies: the claim is the approval, journaled in the start row. Completion runs the tracker live: it refuses when the bound task issue is already closed, then appends the complete ledger row and closes the issue with the ledger file as evidence. The work block names the task issue, the frontier snapshot (`Next:`, then `Frontier:`), and the ledger tail.
- **Session binding** (`session`: the work's short name, plus an optional `objective`): opens a dated work ledger for session work, a session's own multi-batch program that has no spec and no task issue. The in-session directive is the approval (the start row records it; `assumeApproved` stays spec-only), the session todo list is the task structure, and the ledger is the evidence. The name keys a dated slug (`<yyyy-mm-dd>-<name>`), and a rebind by the same name resumes that slug; a name that matches several slugs is refused, naming the candidates. Completion gate: refuses while the todo list holds open items or the ledger lacks a lens-review `verified` row with verdict `OKAY`, naming what is missing.

The session work block carries the slug, the objective when one was given, the binding status, the ledger tail, and the task-structure pointer: a fixed sentence that names the session todo list and says to rebuild its open items from the ledger's task rows on a rebind. It parses no checkbox rows and prints no task list of its own, so the todo list stays the single task-structure surface.

For a spec binding, the [frontier](../../GLOSSARY.md) is the open tasks that can run now. It takes the earliest wave with open work and skips tasks whose `Blocked by:` ids name open tasks.

The block prints the first as `Next:` and each further task as `Frontier:`, ten `Frontier:` lines at most. The tenth line counts the rest instead of naming a task. Rows of the final verification wave get no `Frontier:` line. When every open task waits on an open blocker, a `Blocked:` line stands in for `Next:` and counts them.

Companion skill: `torus-execute` (tracks progress in the spec's checkboxes or the session todo list, journals via `work_note`, ends via `work_complete`). Spec coordinates (waves, tasks, slugs) stay in the spec and ledger; landed commits and code comments never carry them.

### `verdict`

The structured verdict channel: a child-callable tool that records a run's verdict on the run record, replacing the stdout verdict lines a run without a work binding used to end with (which the parent had to grep for).

| Tool | Purpose |
| --- | --- |
| `torus_verdict` | Record this run's verdict on the run record: appends one `<torus:verdict value="OKAY\|REJECT\|PASS\|BLOCKED" ts="<ISO-8601>"/>` marker line at column 0 to the file named by `TORUS_RUN_LOG` (a single-line `appendFileSync` append; one verdict per run, last call wins). Refuses when the session carries no `TORUS_RUN_LOG` (no run record to write to) |

The parent designates the record at spawn: a delegated engine child gets its own log path as `TORUS_RUN_LOG` (the `engineChildEnv` plumbing), and the automode gate one-shot gets a gate-scoped record file under the state directory, removed before each spawn so a previous attempt's verdict can never survive as the current one's last word. Registry parses the last column-0 marker back (`parseVerdictMarker`), and the verdict surfaces as the `outcomeVerdict` field on the delegation result, the delegation-result wake details, and the `torus_results` structured content; undefined when the run recorded none. Child text is indented two spaces in record logs, so marker-shaped prose can never impersonate the marker (the same column-0 convention the other `<torus:*>` tags enforce).

- **Interactions:** delegated children load the extension and may call the tool mid-run; the per-run verdict fold on `finishDelegation` (exit code, engine error, no-progress tail) keeps its own `verdict` name and its separate result slots, distinct from the recorded `outcomeVerdict` field the delegation result carries

### `handoff`

Session handoff: continue a long-lived session in a fresh one at a slice boundary, instead of carrying a large transcript into work it no longer serves.

| Surface | Purpose |
| --- | --- |
| `handoff_session` | Request the handoff from the model: records the brief and an optional note to its successor, then ends the run; the session is replaced after it settles |

- **Commands:** `/handoff [brief]`: create a replacement session (`ctx.newSession` with the current session as parent), copy the goal state to the new session, rebind an active spec execution to it, and send a kickoff user message; the brief argument rides the kickoff verbatim, a bare `/handoff` sends a continue-as-before prompt, and a brief from `handoff_session` is used when args are empty. When the model passed an `addition`, the kickoff carries it as a second labeled section after the brief: a note in the model's own voice (standing context, decisions, operating rules) that the successor treats as its own standing instructions. Only the tool collects an addition, and it rides the kickoff once rather than persisting, so nothing new is stored on disk
- **Hooks:** `agent_settled`: dispatch the requested `/handoff` as a command (the engine's tool-requests-a-command pattern, since session replacement is command-context only); when nothing was requested, notify once when context use is at or above half the window after a spec completion or with an active goal

The replacement gate is composite: idle with no queued messages, an empty wake gate, no running delegations, and no live monitor or bg tasks. Bare idleness is not enough, because the session idles while children run and the wake gate may hold entries that would wake the replaced session id and strand (spool files drain only when their own session starts again). Goal state and the work binding are keyed by session id, so only those two migrate; todos and memory re-inject per turn from disk, and spec and ledger files never move. In an autonomous goal session the model itself chooses the handoff via `handoff_session` at the slice boundary; threshold compaction stays the mid-flight fallback, since a handoff replaces compaction's summary call and cache-rebuild with a zero-cost rehydrate.

### `compact`

Folds the torus session context into the engine's compaction summary, so the goal, work, todo, and memory context blocks survive compaction instead of vanishing with the summarized turns.

- **Hooks:** `session_start`: record session id, repaint context chip; `message_end` + `session_compact`: repaint context chip; `session_before_compact`: generate a summary that carries the four context blocks (goal, work, todos, memory) as summarization focus
- **Interactions:** the only `session_before_compact` registrant, so its ordering in `pi.extensions` never matters (hook composition across extensions is last-wins, but no other extension registers a compact hook): this extension generates the whole summary itself and returns it as the compaction result, since the engine has no way for an extension to mutate the built-in summary's custom instructions

The hook fires for every compaction reason (`/compact`, context threshold, overflow recovery). When all four blocks are empty (no active goal, work, todos, or memories) the handler is a no-op and the engine's default compaction runs unchanged; the same fallback covers a failed summary call, and the handler never cancels a compaction.

### `worktrees`

Git-worktree lifecycle under one canonical root outside the repo (`$TORUS_HOME/worktrees/--<repo>--/<branch>`).

| Tool | Purpose |
| --- | --- |
| `worktree_create` | Create a worktree (branch, base, setupCommand, repoPath); sets up dependencies (explicit command or detected: go/npm/cargo/uv/pip) |
| `worktree_merge` | Merge back (branch, subject, strategy squash\|ff, keep, integrationBranch, teardownCommand, repoPath): rebase → ff when possible, else squash (strategy 'ff' refuses when ff is impossible; 'squash' always squashes; a single-commit squash keeps the original commit message) → tree-identity proof → best-effort teardown → only then branch delete, with clean conflict aborts |
| `worktree_remove` | Remove (branch, force, teardownCommand, repoPath); never deletes the branch |

- **Env:** `TORUS_WORKTREES_ROOT` (root override)
- **Interactions:** registration is skipped entirely when `TORUS_ENGINE_CHILD=1` (parent sessions only)

Each tool takes `repoPath`, the absolute path of the primary checkout, so a session whose working directory is elsewhere can manage that repository's worktrees; a relative value is refused. Omitted, the tools act on the repository around the session's working directory.

A `torus:worktree` statusline chip counts this session's live worktrees as `wt:N` (create increments; merge without `keep` and remove decrement). The count is session-scoped: other sessions' worktrees never appear in it, and branch names stay in the tool output and the fleet view.

### `exit`

`/exit` as a faithful alias of pi's `/quit`.

- **Commands:** `/exit`

Same graceful shutdown as `/quit`, so `session_shutdown` events and extension disposal still fire.

### `incognito`

Memoryless sessions: `torus --incognito` (or `TORUS_INCOGNITO=1`) disables memory reflection and dreaming and sweeps the project state dir's derived artifacts on exit, including undelivered wake markers. Opt-in per session; a run launched without the flag writes everything normally.

- **Commands:** `/incognito` (outside the mode: refuses with a restart hint; inside it: reports what the sweep removes)
- **Statusline:** a warning `incognito` chip on the `torus:incognito` key, painted on `session_start` and never cleared: the mode is fixed for the process lifetime, so the chip keeps the memoryless state visible for the whole session. A plain run paints nothing.

What the mode does:

- Memory's dream consolidation and idle reflection gate off, and manual `/reflect` refuses. Dream/reflect work that was already in flight when the mode matters (a resumed incognito session) is also swept: the memory paths re-check the flag parent-side after a dreamer returns, so no proposal written after the check survives to the next session.
- On session start and on shutdown, the incognito sweep deletes the project state dir's `logs` (delegation logs), `monitors`, `bg`, `reflect-state`, `specs`, `work`, `goal`, `todo`, and `wake-spool` directories. The rest are exactly the artifacts pi's session-search tools read, so anything left would keep the session's activity searchable; the wake spool holds undelivered result tails that would otherwise flush into a later session.
- Two things are deliberately never swept: pi's own session transcript (pi rewrites it on every turn, so deleting it mid-run corrupts the session; deleting it on exit is the harness's call, not torus's), and the state-dir `child-sessions` root (live children still write there; the child-sessions layout already keeps those transcripts out of pi's default `/resume` tree). Run-record beacons under `~/.torus/runs` are identity-only (agent names and token counts, no task text) and stay for fleet bookkeeping.
- Sweeps are best-effort and idempotent: every target is removed independently, survivors are reported, and repeated sweeps (start, finish-time, shutdown) are no-ops on empty dirs.

The launcher strips the flag from the engine argv and exports `TORUS_INCOGNITO=1` for the session (the flag overrides a pre-set env value), mirroring `--permission-mode`. Inside the mode, a sweep fires when each delegation finishes (its log goes immediately, so a crash never leaves that session's logs behind) and on reflection completion; the shutdown sweep catches everything else.

### `session-title`

Auto-naming via the same surface `/name` and `--name` use (`pi.setSessionName`), modeled on OpenCode's hidden title agent.

- **Commands:** `/rename [focus hint]`: regenerate on demand from a layered whole-session brief (every user turn in order, first turn capped and middle evenly sampled only past a budget; the last assistant outcome; data-only task state from todos, goal, and spec progress), with an optional focus hint; overwrites the existing name
- **Hooks:** `session_start`: reset attempt counter; `turn_end`: auto-title while unnamed
- **Env:** `TORUS_TITLE=0` disables auto-titling (`/rename` stays manual; env-only); `TORUS_TITLE_MODEL=provider/model` overrides the generator (default: the fast chain walked candidate-by-candidate, each try capped at 15s of stream silence with provider retries off, durable failures and quota/spec-limit errors marking the shared no-work cooldown while plain rate limits stay unmarked, then the session model; config: `sessionTitle.titleModel`)
- **Interactions:** model cascade resolves through `ctx.modelRegistry`; sessions' search and pi's session picker display the names

After each completed turn while the session is still unnamed (first real user prompt as context), one cheap no-tools flash-model call runs in the background: silent on failure (max 3 attempts), never overwriting a user-set name, never running in delegated engine children. Titles are sanitized (thinking stripped, first line, ≤100 chars).

### `ask`

Structured user questions: labeled-option select dialogs (1–4 questions, 2–6 options each) via the TUI.

| Tool | Purpose |
|---|---|
| `torus_ask` | Ask structured questions (questions[] with question/header/options; options may carry description and monospace preview; `multi` allows any subset of options) |

The dialog always appends a `Custom…` free-text row and a `Chat more about this` row, so callers never add their own "Other"/"discuss" options. In the TUI, all questions render in one dialog: ←/→ (`h`/`l`) or clicking the stepper tabs moves between them, answers are kept and editable when revisiting, and clicking a row commits it. Within a question, digits jump-commit an option, `n` attaches a note to the highlighted option, `tab` opens the custom field, and options with a `preview` (ASCII mockup, snippet, diagram) render side by side. `multi: true` questions show `[x]`/`[ ]` checkboxes: space or digits toggle options, Enter commits the joined set, and `Custom…` replaces it. Choosing `Chat more about this` returns a discuss-first directive instead of an answer. In non-interactive contexts the options are returned so the model decides and notes the choice. Question, header, label, and description strings are sanitized before rendering: control characters and whitespace runs flatten to single spaces; `preview` keeps line breaks and tabs but loses other control characters.

### `ui`

The `torus` statusline segment and the torus startup banner.

- **Hooks:** `session_start`, `turn_start`, `model_select`, `thinking_level_select` (effort tracking for the identity block), `message_end`
- **Env:** `TORUS_ENGINE` (display only; the engine tag appears only when overridden); `TORUS_STATUSLINE_COST=0` disables the session-cost chip; `TORUS_BANNER=0` keeps pi's built-in startup header

Renders the brand, then the identity block (persona, shortened model id, thinking effort, all in the persona's truecolor RGB), then dim provider availability. Health follows: the MCP connected count (`mcp:N`, success/warning; polled as the `mcp` section describes). The session objective never rides this line (a text head dominated it, a bare `goal:active` marker was dropped in favor of the banner); the goal extension paints the `torus-goal` banner widget instead. Model and effort are event-tracked module state, so every writer renders the same line.

One more chip: the session spend chip (`cost:$…`) on its own `torus:cost` chip key, folding this session's assistant `message_end` usage through the shared engine-child tally reducer and rendering with `formatCost`: `$0` shows only once tokens were spent, and the chip stays absent until something measurable happens. On `session_start` the tally is seeded from the session's own entries (folded through the same reducer), so resuming a conversation keeps the spend its earlier engine process recorded instead of resetting to absent; a genuinely fresh session still starts blank. Spend by registry runs the session dispatched (delegations, team members) appends as a warning-colored `+$fleet` suffix, `cost:$own+$fleet` (a bare `cost:+$fleet` when the session itself has spent nothing): the ui extension subscribes to usage-bearing delegation record changes (`onDelegationUsageChange`, fired on every per-turn update, finish, and rehydrate) and folds each record's cost delta into a session-keyed total, so finished-record eviction never loses it and recovered run records restore it after a restart. A `/reload` orphans live runs (their driving closure dies with the old roster instance), so the roster reconciles running records it does not drive from their child session transcripts at every `session_start` and `turn_start`; snapshots are absolute, the fold stays idempotent, and a background run's final cost lands on the next interaction boundary. Source of the persona color map used by persona-theming. There is deliberately no in-flight delegation chip: the fleet strip below the chips is the live-run surface, so a counting chip would duplicate it (the `+$fleet` spend suffix carries dollars only, not run state).

The torus statusline is torus-rendered, not an engine status key: every torus chip (the main segment plus `torus:bg`, `torus:cost`, `torus:incognito`, `torus:monitor`, `torus:sandbox`, `torus:todo`, `torus:worktree`) lands in a shared `Symbol.for` chip store that a `torus-statusline` widget paints above the input box, above the fleet strip. Chip boundaries join with the same dim ` · ` the main segment joins its own pieces with, so the strip reads as one series instead of dots collapsing into spaces. The widget wraps chips onto a second row when they exceed the terminal width instead of the engine footer's single truncated line (capped at two rows so a chip flood cannot squeeze the editor; rows never open or close with a separator); writers call `setTorusChip(key, text)` from any extension module instance and the store repaints through the widget's hook. The `lsp:N` segment is absorbed, not written: the engine hands every extension in a session one shared `ui` context, so a wrapper on its `setStatus` (installed each `session_start`, marked against stacking) intercepts pi-lsp-client's `pi-lsp` footer status, restyles `LSP N` to `lsp:N` with the SGR colors surviving verbatim, and clears the footer slot; the text lives on a `Symbol.for` global so buildStatus renders it in the main segment, right after the mcp count, in every ui module instance. Transient parts (`init N`, `Installing …`) keep their own wording, other keys pass through untouched, and an upstream rename of the key would silently degrade back to the footer chip. A `torus-dock-gap` widget registered after the strip paints a row blank, spacing the chips, strip, and goal banner off the editor border (the engine spaces the chat side of the dock the same way); without it the working spinner embedded in that border renders flush against the status block. Registered between the strip and the gap, the `torus-goal` banner paints one full-width row in the status band when a goal is active or paused: `▶ goal` in warning while active, `■ goal` dim while paused, joined by the same dim ` · ` separator the chips use to the collapsed objective head, truncated to the terminal width at render. Complete or unset renders nothing. Every band row opens with a glyph head (`◉ torus` on the chip row, `◆ fleet N` on the strip, `▶ goal`/`■ goal` on the banner) padded to one shared column, so the row separators stack into a single vertical line. The torus row pads only while a fleet or goal row shares the band (alone it renders bare, so the pad is never dead columns), reading liveness from registry and goal state rather than the strip's last render so every row agrees within one repaint pass. The pad helper lives in `extensions/text.ts` (`STATUS_HEAD_WIDTH`, `padStatusHead`) and keys off the plain head, since styled text cannot be measured.

On `session_start` (interactive only) the same extension swaps pi's built-in startup header for a torus banner: the torus mark (a brand-teal ring with an amber glint, six half-block cells over two lines in the geometry of pi's own logo; terminals that misalign half blocks, Apple Terminal among them, get the `torus` text wordmark instead) with the payload and engine versions in the same shape `torus --version` prints, the engine's compact keybinding hints rebuilt through `keyHint`/`keyText` from the live keybinding config, and an onboarding line pointing at both torus and pi. `ctrl+o` keeps working because the component implements `setExpanded`: the expanded view adds the fleet row (`/roster`, `/doctor`, `alt+t`) and the launcher row (`torus serve`, `torus acp-agent`, `torus --help`) above the engine's full keybinding sheet. `quietStartup: true` leaves the header silenced, `quietStartup: "header"` drops the loaded-resources suffix, and `TORUS_BANNER=0` restores pi's own header. The hint rows mirror the engine's built-in header lists and follow the pinned engine, so pin bumps should re-check them.

### `mesh`

The session mesh: the session advertises itself in the project's mesh registry, accepts messages from same-project peers over a Unix socket, and can discover live peers and send them text (or subscribe to their idle transitions). Windows is unsupported (no Unix-domain sockets).

| Tool | Purpose |
| --- | --- |
| `torus_peers` | List the live same-project sessions with id, title, kind, agent, model, and cwd; empty projects say so plainly |
| `torus_message` | Send text to one or more live peers; `to` takes an exact id, a unique id prefix, an exact unique title, or `*` for every live peer (self excluded); the send carries the session's registry identity as the frame's `from`; optional `notifyWhenIdle` rides a `subscribe-idle` frame carrying the requester identity; reports one outcome line per peer (`delivered`, `refused (<reason>)`, `offline`) |

- **Commands:** `/send <session> <text>`: resolve the target like `torus_message` and deliver one message; the outcome surfaces through `ctx.ui.notify` (info on delivery, error on refused/offline), and bare or text-less input answers the usage line at error level
- **Hooks:** `session_start`: bind the per-session listener under `<torusHome>/mesh/sockets/`, upsert the own peer record into the project registry (`$TORUS_STATE_DIR/mesh/registry.json`), and sweep stale entries (dead-pid peers and orphan sockets); `agent_settled`: refresh the own peer record's title from the session name before firing idle notices (an auto-title or `/name` rename reaches peers within one settle, since `session_start` snapshots an empty name for sessions the title agent names later); `session_shutdown`: remove the record, unlink the socket, close the server. A session replacement re-fires `session_start`, which re-binds idempotently (the previous listener closes first)
- **Env:** `TORUS_MESH=0` disables the entire surface (config: `mesh.enabled`); nothing registers when off (no tools, no command, no listener)
- **Interactions:** inbound text is injected through the engine's steered user-message queue under a consistent `[torus mesh] from` header built from the frame's sender identity (title, id, kind, agent, model; empty optional fields dropped, an unnamed title renders as `(unnamed session)`), so a peer message never reads like operator steering; a frame without a sender identity (an older torus sender) delivers with an unidentified-sender header. Connection auth, size and burst caps, the socket layout, and the secret live in [the session mesh section](configuration.md#the-session-mesh) of the configuration reference

A connection authenticates with the project's mesh secret on its first line; a refused connection ends with a reason ack and never reaches injection. On the sending side, a send that does not resolve to a live peer reports `offline` without a connect, an ambiguous target refuses and lists the candidates, and an over-size message is refused locally before any connect (the receiver keeps burst enforcement; the sender keeps no burst state). A send connects once per target: first-line auth, then the payload frames (message, then subscribe-idle when asked); a refused ack ends the connection and the outcome carries the listener's reason.

### `gateway-agent`

The gateway channel bridge inside a gateway-spawned agent session: the session owns a Unix-socket listener that the gateway process holds one persistent client connection to. Inbound `inject` frames carry user text plus its source label and are delivered through the engine's user-message injection with the default delivery; when the turn settles, the captured final assistant text returns to the injecting connection as a `reply` frame. Windows is unsupported (no Unix-domain sockets).

- **Hooks:** `session_start`: bind the socket named by `GATEWAY_BRIDGE_SOCKET` (mode 0600 in a 0700 dir under the gateway data root); `session_shutdown`: close connections, unlink the socket. Without `GATEWAY_BRIDGE_SOCKET` nothing registers at all
- **Env:** `GATEWAY_BRIDGE_SOCKET`: bridge socket path the gateway spawner passes at spawn time (sun_path caps it at 108 bytes)
- **Interactions:** there is no frame-level auth (the filesystem permissions gate access); frames are NDJSON with the mesh size cap; a malformed, over-size, or non-inject frame closes that connection and the listener keeps serving; a reply whose client disconnected mid-turn is dropped and the session stays usable; an inject sent while a turn is active is rejected by the engine's default user-message delivery, so no reply frame is posted for it and the next inject after the settle starts the next turn

### `workspace-memory`

The workspace memory search: a `memory_search` tool that grounds answers in the deployed agent's own material. The search roots come from the per-agent settings file the gateway boot writes (`gateway-agent.json` in the agent dir, section `memory.roots.docs` and `memory.roots.journal`); each root is walked for markdown files, hits are ranked with the shared memory scorer, and a hit carries `{path, preview, score}` with a 220-char preview. Every root must sit inside the agent's data dir.

- **Tools:** `memory_search`: keyword search with `query` and an optional `limit` (default 8); zero-hit success carries an empty hits array
- **Env:** `PI_CODING_AGENT_DIR`: the agent dir holding `gateway-agent.json` (a gateway-spawned session receives it from the gateway; without it the default engine dir is used)
- **Disabled path:** a missing settings file, an absent `memory` or `memory.roots` section, or both root slots unset register no tool and print nothing (the flag shape is absent roots = no tool). Present-but-invalid config is fail-closed instead: malformed JSON, a mistyped or relative root, or a root outside the agent's data dir prints one stderr warning and registers nothing

## Platform support

Every torus extension declares its platforms and external binaries in an exported `PLATFORM_SUPPORT` descriptor. The default export gates on it before registering anything: on an unsupported platform the extension registers nothing, records the decision, and prints one stderr notice like `[torus: platform] interactive skipped on darwin`.

The descriptors are the single source of truth for platform support. `/doctor` renders the live view: loaded count, skips, and required binaries missing from `PATH`. A contract test fails the build when an extension ships without a declaration. This page keeps no per-extension platform matrix, so it cannot drift from the descriptors.

- Vocabulary: `linux`, `darwin`, `win32`.
- `deps` entries are diagnostic metadata. `/doctor` probes required ones; nothing gates loading on them.
- `TORUS_PLATFORM` overrides detection for tests and simulation. Invalid values warn and fall back to the host platform.
- Skips are announced once per extension per process. There is no silencer.
- External packages under `node_modules` are never gated. torus cannot annotate their internals.
- `torus serve` and `torus acp-agent` run outside the manifest. `serve` applies the same gate at startup and exits when unsupported.
- Shared modules stay cross-platform. Their platform-sensitive behavior surfaces as optional deps on the owning extension, `tmux` under `roster` for example.

The shared-modules consumer map lives in [docs/contrib/internals.md](../contrib/internals.md).

## Child set

Delegated children load: `mcp`, `comment-checker`, `hashline`, `pathmask`, `toolchain`, `vision`, `guards`, `astgrep`, `sessions`, `work`, `verdict`, `model-fallback`, `mesh` and `cc-safety-net`; `work` registers only `work_note` in children, and `verdict` rides the set so a child can record its run's verdict on its own record. The other two bundled packages, `pi-web-access` and `pi-lsp-client`, are opt-in per spawn (`childExtensionArgs` in `extensions/engine-child.ts`): a child loads a pack only when its persona's `tools:` whitelist can reach it, so `builder` and `librarian` get `pi-web-access` while no bundled persona gets `pi-lsp-client`; ACP sessions have no whitelist and load both. Children get **no** roster/team/fleet/handles/browser (they cannot recurse delegations), and worktree tools are additionally gated by `TORUS_ENGINE_CHILD`.

## Bundled packages

### `cc-safety-net` (external package)

Destructive-command and secret-access blocker, from npm: a bundled package, not a torus extension entry.

- **Commands:** `/cc-safety-net`: help + policy

Registers a `tool_call` guard that parses bash commands (posix shell analysis; wrapping/reordering doesn't evade) and applies secret rules to read/edit/write/search tools. Malformed input fails toward blocking. Policy lives in `.cc-safety-net/`; in torus it is why `.npmrc` writes are agent-blocked (humans use `./make.sh npmrc`). The main session gets it through [automode's factory](#automode), which skips registration in bypass mode, matching every other guard; delegated children load the raw package directly (see [Child set](#child-set)).

### `deferred-packs`

Stands in for `pi-web-access` and `pi-lsp-client` in the manifest so the main session does not pay for them before the first turn. The two packs are the largest share of the harness's cold-start cost (`npm run bench:startup` prints the split): a single large bundle plus a TypeScript source tree, both through the engine's TypeScript loader (jiti). Its factory returns at once, and the packs load later through the same loader and alias map the engine uses, so their tools, commands, and shortcuts register exactly as they did from the manifest.

- **Load timing:** in a TTY session, after the TUI's first frame reaches stdout; in a session with no TTY (rpc, print), once the event loop has been quiet for a few poll ticks after `session_start`. The first `before_agent_start` of any session waits for the load, so the model never sees a session without their tools. Metadata commands (`--list-models`, `--help`) start no session and never load the packs.
- **Events:** `session_start` (replayed to a pack that subscribes after the event fired); `before_agent_start` (a turn that starts while the packs load waits for them, and the emission in flight is forwarded to the handlers the packs registered meanwhile, which the engine's per-emission snapshot would skip)
- **Interactions:** a pack that fails to load leaves the session without its tools and says so once on stderr (`[torus: deferred-packs] <pack> failed to load: ...`)
- **Env:** `TORUS_ROOT` (exported by the launcher; a source checkout resolves the root from the extension's own location)

### `pi-web-access`

Web access suite.

| Tool | Purpose |
| --- | --- |
| `web_search` | Search (30+ providers, fallback chains, batch queries) |
| `fetch_content` | Fetch (readable/raw/answer modes; GitHub repos/PRs/issues, YouTube + local video with frame extraction, PDFs, images) |
| `get_search_content` | Bounded retrieval from the private cache, with findText |
| `source_check` | Claim-evidence artifact with passage citations |

- **Commands:** `/curator`, `/google-account`, `/search`, `/websearch`
- **Config:** `~/.pi/agent/web-search.json`
- **Interactions:** loads in the parent through `deferred-packs` (after the TUI's first frame); a child loads it only when its persona's `tools:` names one of its tools (see [Child set](#child-set))

### `pi-lsp-client`

LSP tools over a shared server pool (lazy spawn, refcount, idle reaping, crash retry); 40+ builtin servers, custom servers via `.pi/lsp-client.json`.

| Tool | Purpose |
|---|---|
| `lsp_diagnostics` / `lsp_goto_definition` / `lsp_find_references` / `lsp_symbols` / `lsp_prepare_rename` / `lsp_rename` | Language-server operations over the pool |

- **Commands:** `/lsp`: status / install / warmup
- **Interactions:** `/doctor` probes `typescript-language-server`; loads in the parent through `deferred-packs`, in a child only when its persona's `tools:` reaches an `lsp_*` tool, and in every ACP session

## `torus serve`

`torus serve` (`extensions/serve/index.ts`) is an authenticated HTTP surface over the delegation core: session-free `runDelegation()` calls that land in the shared registry, fleet-visible like any other delegation, carrying `srv-` handles. The server binds loopback by default, never starts implicitly (the launcher intercepts the subcommand before the pi passthrough), and `TORUS_SERVE=0` refuses startup with exit 1. It exposes `GET /health`, the bearer-authenticated `POST /run` and `GET /runs`, scheduled `triggers`, and secret-authenticated webhook routes. The `Bearer` token is minted at first start into `~/.torus/serve/auth.json` (mode 0600), and per-trigger `lastFired` state persists to `~/.torus/serve/triggers-state.json` so a restart within the interval does not re-fire; `port`, `bind`, `tokenPath`, and `triggers` resolve from the unified config's `serve` section. Webhook payload values are untrusted input: each rendered `{{payload.*}}` value reaches the delegation task wrapped in a labeled untrusted-input fence, stripped of control and invisible characters, byte-capped with an explicit `[truncated: N chars dropped]` marker, and collision-proofed so payload text cannot close the fence or forge markers. External workflows composing prompts from untrusted payloads (a CI reviewer over PR data, say) apply the same fence through the `runtime/bin/fence.mjs` CLI: stdin JSON, stdout carries only the fenced block. GitHub-class webhook triggers verify `X-Hub-Signature-256` (HMAC over the raw body, before parsing), route on event/action/repository filters, and drive either a single reviewer delegation or the unattended stage chain via `driver: "auto"` (serialized process-wide, crash-resumable from the persisted spec artifact). The full route table, auth lifecycle (constant-time `timingSafeEqual` comparison over sha256 digests), trigger caps (`everyMinutes` minimum 5 for scheduled triggers, max 8 triggers, `everyMinutes` optional for event-driven github triggers), and webhook handling live in [docs/reference/serve.md](serve.md), the canonical guide.

## `torus gateway`

`torus gateway` (`extensions/gateway/index.ts`) is the deployment-scoped gateway for one deployed agent: a launcher surface like `torus serve`, intercepted before the pi passthrough, the process being the gateway rather than an engine session. Boot is fail-loud and ordered: it loads the agent spec through the fail-closed loader (`extensions/gateway/spec.ts`), materializes seed content into the data root (`extensions/gateway/seed.ts`), and prepares the per-agent `{data}/agent/` directory; an invalid spec, a missing seed source, or a missing `--spec`/`--data` flag exits 1 naming the offending JSON path or flag. The HTTP surface is `GET /health` answering `{ok, version}` with the payload version; `port` (default 4748) and `bind` (default 127.0.0.1) resolve from the unified config's `gateway` section overridable per launch via `--port` and `--bind`. Channel, automation, and delegation surfaces attach through later boot steps.

## Ambient model calls

Where torus itself spends model calls (and where it looks like it might but doesn't), recorded with the decision on adopting the engine's classifier Models API: `ctx.modelRegistry.classify()` with in-pin `@cf/cloudflare/clef*` catalog models. The bar for adoption: a genuine classification, a binary or few-label decision on short text, not generation.

| Call site | Trigger | Model today | Kind | Adoptable |
| --- | --- | --- | --- | --- |
| `session-title` (`generateTitle`, a direct `modelRegistry.stream` call) | first `turn_end` with a real user prompt and no session name (background, 3 attempts); `/rename` regenerates from a layered session brief (user turns, final outcome, task state) | candidate walk via `resolveTitleCandidates` (`TORUS_TITLE_MODEL` pin → authed fast-chain entries in order, each attempt capped at 15s of stream silence with provider retries off → session model) | Generation: a novel ≤50-char title from free text | No: `classify()` answers fixed-label choice/bool/score questions and cannot mint a title; picking among canned titles would gut the feature |
| `compact` (`defaultGenerate`, a direct `modelRegistry.complete` call) | compaction with non-empty context blocks: `/compact`, context threshold, overflow recovery; a failed call falls back to the engine's default compaction | session model | Generation: the compaction summary that carries the goal, work, todos, and memory blocks as summarization focus | No: authoring a summary is generation, not a closed-label decision; `classify()` cannot write the prose |
| `memory` dream + reflect (`runDelegation` to the `dreamer` agent; gating itself, `reflectDecision` over `reflect-state` counters, is pure arithmetic) | `agent_settled`: dream after 6 h with undreamed log activity, reflect after `TORUS_REFLECT_TURNS` settles or 10 min idle, both skipped in one-shot print/JSON sessions; `/reflect` works everywhere | full engine-child delegation walking the agent's model chain (read-only tools) | Generation + tool use: reads store/transcript/logs, authors ENTRY:/DELETE:/PROFILE: blocks | No: a one-shot classifier over JSON state cannot read files or author structured proposals |
| `comment-checker` | every `edit`/`write` tool call | none: language comment-prefix table plus regexes over added lines | Deterministic check (no model) | No: no call to replace, and prefix matching is exact; a classifier would be slower and less reliable |
| `monitor` | each interval check cycle | none: `spawnSync` plus output-hash compare | Deterministic check (no model) | No: no call to replace |
| `prompts` persona switch | `alt+p` / `/persona-*` | none for inference: `modelRegistry.find` + `setModel` only selects the session model | Model selection (no call) | No: nothing is inferred |

Decision: no-op. No ambient call site is a genuine classification, so `TORUS_CLASSIFY_MODEL` is deliberately read nowhere and behavior is unchanged; revisit when a call site with a genuinely closed label set appears.

## Configuration

torus reads configuration from three layers: the user's `~/.torus/config.json` (registered sections plus single-value knob sections), engine-owned pi settings under `~/.pi/agent/` and project `.pi/` files, and per-session env vars and launcher flags. The registered-section table, the full environment-variables table mapping every `TORUS_*` var to its config key, the project-level `.torus/config.json` rules, the `torus.sandbox` file policy, and the `torus config status` inspector live in [docs/reference/configuration.md](configuration.md), the canonical guide.
