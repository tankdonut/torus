# Security policy

torus is a coding-agent harness: it runs a language model with tool access (files, shell, network) on your machine. This page states what torus defends against, what it does not, and how to report problems. The full tool, command, and environment-variable catalog is [docs/reference/extensions.md](docs/reference/extensions.md).

## Threat model

- **Untrusted repository content.** Everything an agent reads (source, docs, test fixtures, issue text pasted into a prompt) is untrusted input. The standing risk is prompt injection: content crafted to steer the agent into exfiltrating data, mutating files outside the task's scope, or talking its way past its guards. torus assumes any readable file may be the attacker's channel.
- **Delegated subagent output.** Children (`/explorer`, `torus_fanout` / `torus_chain` steps, team members) run in their own sessions; their reports land in the parent conversation as follow-up messages. A child that read injected content can relay it. Parent sessions frame delegation results as data, but nothing authenticates a report's origin.
- **Agent-writable config consumed by trusted processes.** Several files under `~/.torus/` and `~/.pi/` are writable by the agent's bash/write tools and are later read by torus or the engine as configuration or instructions (see [Trust handoffs](#trust-handoffs)). Anything the agent can write, an injected instruction can eventually write.
- **Prompt injection between team members.** Team members write reports to mailbox files (`~/.torus/state/--<project>--/teams/<id>/mailboxes/`); the lead reads outbox content verbatim into its own context. One agent's output is the next agent's untrusted input.

## Guard inventory

- **Context guards**: [extensions/guards/index.ts](extensions/guards/index.ts). Always-on (`TORUS_GUARDS=0` disables):
  - Bare `cat` / `head` / `tail` file dumps in bash are blocked, with a pointer to the read tool.
  - Bash mutations of the memory store (`~/.torus/memory`: mutating git verbs, `--no-verify`, redirects, file mutations) are blocked, so memory writes go through `torus_remember` / `torus_forget`.
  - Write-tool full rewrites near-identical to disk content (≥ 0.7 line overlap on files ≥ 5 lines) are blocked in favor of targeted edits.
  - Bash file dumps and write-tool calls through a symbolic link in the path are blocked (resolve the real target first).
  - Oversized tool output is truncated.

  These are context-integrity guards, not a security boundary.
- **cc-safety-net**: the bundled npm package `cc-safety-net`, registered in main sessions by [extensions/automode/index.ts](extensions/automode/index.ts). Always-on `tool_call` guard: posix-shell secret analysis and `.npmrc` agent-blocking. Delegated children load the raw package directly ([extensions/engine-child.ts](extensions/engine-child.ts)); policy is configurable under `.cc-safety-net/`; registration is skipped in bypass mode.
- **Sandbox**: [extensions/sandbox/index.ts](extensions/sandbox/index.ts). Opt-in (`TORUS_SANDBOX=ro` or `=full`; `TORUS_SANDBOX_DEFAULT=ro|full` runs an environment default-on), off by default; delegated children of tiered roster personas get their tier without any config. Per-command isolation of agent bash calls built on `@anthropic-ai/sandbox-runtime`: writes confined to the workspace (plus tmp and worktree/git plumbing), network restricted to a curated exact-host allowlist plus user additions. In `ro` and `full` sandboxed bash also cannot read the personal directories (`~/Desktop`, `~/Documents`, `~/Downloads`, `~/Movies`, `~/Music`, `~/Pictures`; extendable, `TORUS_SANDBOX_READ_DENY=off` clears). Degrades to unsandboxed (with a one-time notice) when the runtime is missing or init fails; bash is never bricked.
- **Approval**: [extensions/sandbox/approval.ts](extensions/sandbox/approval.ts), folded into the sandbox extension. Trust-on-denial dialogs for the sandbox network allowlist: when sandboxed bash hits a non-allowlisted host, the user chooses Allow once / Always allow (this project) / Deny / Custom host. "Always" decisions persist under `~/.torus/state/--<project>--/sandbox-hosts.json`, outside the sandbox's writable roots, so an agent cannot self-escalate by editing them. Headless sessions auto-deny.
- **Automode**: [extensions/automode/index.ts](extensions/automode/index.ts). Opt-in auto-approval for unattended runs (`TORUS_PERMISSION_MODE=auto` or the `--permission-mode auto` launcher flag); in default mode the extension is inert and no decision model is called. A decision model classifies each bash command, with deterministic layers first: `deny`/`ask`/`allow` prefix rules from the user config, then a critical-operation floor (`sudo`/`su`, recursive forced `rm` on root or home paths, force pushes, recursive `chmod`/`chown` on root paths) that no allow rule, fast path, or cache entry can shortcut. Interactive sessions ask through a dialog, headless sessions block, and every decision appends one JSON line to `automode.log`. The layer only tightens: guards, cc-safety-net, sandbox, and approval denials still win, and a project-level `.torus/config.json` may add `deny` and `ask` entries while its widening keys are refused at load. Residual risks: the judge is a language model reading the same injectable context as the agent, and when every decision-model path fails an ordinary command still runs unjudged (its tool result carries an `[automode]` annotation); a critical-floor command restores the ask instead. The full pipeline and judge tiers: [docs/reference/extensions.md#automode](docs/reference/extensions.md#automode).

`torus --permission-mode bypass` (a startup-only flag, not settable mid-session) skips every control listed above for the session: guards, cc-safety-net, sandbox, approval, and the automode classifier.

## Trust handoffs

Agent-writable files that trusted processes consume:

| File | Consumed by | Mitigation |
| ---- | ----------- | ---------- |
| `~/.torus/config.json` (`keywords` section) | `extensions/prompts/index.ts`: keyword values are matched against user messages and appended verbatim to the next turn's system prompt | **Unmitigated.** The write-tool guard that covered the standalone keywords file was removed with the file; config.json sits in the agent-writable torus home with no dedicated block, so edits to keyword rows land on the next session's prompt. Bash-side writes were never covered. |
| `~/.torus/config.json` (`automode` section and top-level `permissionMode`) | `extensions/automode/index.ts` reads the user file's rules at session start and, with no env var set, its `permissionMode` default: `allow` entries auto-approve commands, and `"auto"` opts future sessions in | **Unmitigated.** Same exposure as the `keywords` row: the file sits in the agent-writable torus home with no dedicated write block, so edits land on the next session. `bypass` is refused from config.json; auto mode and widened `allow` entries are not. |
| `~/.torus/state/--<project>--/teams/<id>/team.json` + `tasks.json` | Team tools (`team_status`, `team_task_*`, and `team_respawn`, which revives members from the persisted spec) | Partial. Agent and member names are gated to `^[a-z0-9-]+$` before reaching shell command lines or tmux format strings; tasklist updates take a lock and re-read on mtime change. Spec and task text are otherwise consumed as-is. |
| Monitor commands (`torus_monitor`, `torus_monitor_stop`) | `extensions/monitor/index.ts` re-executes the stored command string via `bash -c` on an interval for the session's lifetime | **Unmitigated.** Bounded to 5 monitors, ≥ 5 s interval, 30 s per run, but the command executes with the session user's privileges on every tick. |
| `~/.pi/mcp.json` | The pi engine reads MCP server configs; `command` / `args` entries spawn local processes at session start | **Unmitigated by torus.** Engine-owned user config. torus's own registrations (`context7`, `grep_app`) are remote URLs registered in-session, with no local spawn. |
| `.tool-versions` (nearest to the session cwd, then the torus home's) | `extensions/toolchain`: the declared plugins and versions drive `asdf install` into the data dir, and the resolved toolchain directories lead the bash tool's `PATH` | Partial. The file is repo-controlled (it ships with the checkout), and an install spawns only the plugin hooks already present under the data or seed dir; a plugin the image does not pin has no source and is reported, never fetched. |

The toolchain extension's own `asdf` spawns (plugin installs) pass through neither the automode judgment nor the sandbox extension, which judge tool calls only: the install pass runs inside the extension's resolution chain, not as agent tool calls, so it is not judged, logged, or confined the way a bash call is.

## Serve (headless listener)

`torus serve` exposes delegations over HTTP ([docs/reference/serve.md](docs/reference/serve.md)). Threats specific to the listener:

- **Unauthenticated access to `/run`.** Anyone reaching the port can spend the account's models. Mitigation: a bearer token (32 random bytes, 0600 file, constant-time compare) guards every route except `GET /health`, and the default bind is loopback. Reaching the port at all requires local access. `TORUS_SERVE=0` is a kill switch.
- **Webhook secret leak = arbitrary task fires.** Each webhook's `X-Torus-Secret` is that endpoint's entire trust boundary: holding it lets a caller fire the trigger's task on demand, and the templated task is still acted on by an agent with the process's credentials. Payload fields render JSON-stringified into the task (`{{payload.x}}`), so bodies stay data rather than free-form task text. That limits the blast radius; it does not eliminate it.
- **Payload → prompt injection (residual).** Webhook bodies are untrusted input that lands inside agent prompts; stringification preserves type but does not neutralize instructions hiding in string values. Delegated agents carry their standing untrusted-input clauses, and a task like "act on {{payload.body}}" still hands attacker-chosen text to a model with tool access. Prefer payloads that carry identifiers, not prose. GitHub-class webhook triggers add a second ingest credential: payloads are verified with `X-Hub-Signature-256` (HMAC over the raw body, keyed by a per-trigger secret shared with the repository's webhook settings) before parsing, and the payload's repository must match the trigger's configured repo. Verification proves the sender is GitHub; the payload content remains untrusted data with the same injection residual. Driver-class triggers (the unattended stage chain) occupy the approver seat by construction: plans execute under `assumeApproved` with the journal recording `approval: "assumed"` (audit trail, not human review).
- **Bind exposure.** Loopback by default; a `0.0.0.0` bind puts both the bearer surface and every webhook path on the network with no TLS. That is an explicit opt-in. Treat the tokens/secrets as network credentials in that posture and front the listener with a TLS-terminating proxy.

## Engine and OS boundary

torus does **not** provide:

- **OS-level sandboxing or containment.** The opt-in sandbox confines agent *bash* calls only, and only when it is active (`TORUS_SANDBOX=full` or `=ro`, or a tiered persona's default on a delegated child). Sandboxed bash additionally cannot read the personal directories (`~/Desktop`, `~/Documents`, `~/Downloads`, `~/Movies`, `~/Music`, `~/Pictures`). Read, write, edit, and the engine's own filesystem access run unsandboxed; with the sandbox off (the default unless `TORUS_SANDBOX_DEFAULT` opts the environment in), bash does too.
- **Secret storage.** API keys live in environment variables and engine config files readable by any process the agent spawns. Nothing vaults or redacts them at rest.
- **Network egress control beyond the opt-in sandbox.** Provider traffic, engine fetches, and MCP connections are not filtered by torus; the allowlist applies to sandboxed bash commands only.

Process isolation, credential protection, and filesystem permissions belong to the host OS; which tools exist and how the model reaches its provider belong to the pinned pi engine (pin in `package.json`, drift-checked at spawn by `runtime/bin/torus.mjs`). For genuinely hostile input, run torus inside a VM or a container you control. The shipped image runs non-root with a self-contained payload ([docs/deploy/container.md](docs/deploy/container.md)).

## Disclosure

Report vulnerabilities privately via [GitHub security advisories](https://github.com/tankdonut/torus/security/advisories) on this repository ("Report a vulnerability"). torus is a solo-maintained personal project: there is no fixed SLA and no bounty program. Reports are triaged and answered as capacity allows, and fixes ship through the normal release flow. Please do not open public issues for suspected vulnerabilities.

## Distribution and artifact integrity

torus distributes through three channels:

- **GitHub Releases**: the platform binaries, `sha256sums.txt`, the software bill of materials (`torus-sbom.cdx.json`), and per-asset attestation bundles (`*.intoto.jsonl`).
- **Container image**: `ghcr.io/tankdonut/torus`, built by CI with build provenance attached.
- **Git tags**: the `v*` tags in this repository.

npm is not a distribution channel. The `torus` package name on the npm registry belongs to an unrelated, dormant project, so installing from npm gets you that project, not this one.

To verify a binary from a release, run both commands from the directory holding the download; `sha256sums.txt` comes from the same release:

```sh
sha256sum -c --ignore-missing sha256sums.txt
gh attestation verify torus-<os>-<arch> --repo tankdonut/torus
```

The full walkthrough, image included, is in the [verifying artifacts section](README.md#verifying-artifacts) of the README.

Supported versions: the latest release only, through 0.x; the versioning contract is in [docs/guides/updating.md](docs/guides/updating.md).
