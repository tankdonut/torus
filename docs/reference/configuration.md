# Configuration

torus reads its settings from three layers with one precedence rule; this page is the canonical guide to all of them. It covers the unified `config.json` under the torus home and its registered sections, the single-value knob sections and the environment-variables table, the other files under the torus home, the project-level rules, the `torus.sandbox` file policy, engine-owned pi settings, and the CLI and in-session inspectors that report effective state.

## The three layers and precedence

torus resolves settings from three layers:

- **User layer**: `~/.torus/` holds the unified `config.json` and `acp.json`; the engine's user dir `~/.pi/agent/` holds `settings.json`, `models.json`, `mcp.json`, and auto-discovered skills.
- **Project layer**: files inside the working repository: `.torus/config.json`, the `.pi/` files (`settings.json`, `mcp.json`, `lsp-client.json`), `.agents/skills/`, and the `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md` instruction chain. Project `.pi` files are trust-gated: torus reads them only for a project you have trusted.
- **Session layer**: environment variables and launcher flags, attached to the process rather than written to disk.

Precedence for any one setting, highest first: launcher flag over env var over user config over project config over built-in default. A flag wins by setting the env var for one session; a layer that is unset falls through to the layer beneath it.

## The unified config file

User-level torus config lives in one file: `config.json` under the torus home (`TORUS_HOME`, default `~/.torus`), the single user-level source for every section below. The file is user-level by construction, so a repo checkout cannot set it for a session.

| Section | Configures |
| --- | --- |
| `chains` | Model chains per tier plus compatible-provider endpoints; built-in chain providers are credential-gated at resolution (presence-only across the provider's env var, the engine's auth.json, and a models.json `apiKey`; no credential value is ever read or logged), a credential-less provider prints one startup notice naming its env var and its chain entries filter out, chain models a delegation walk or member bootstrap judged no-work, or an ambient title call watched fail to answer, sit out 5 minutes in one shared session-scoped memo that every chain consumer resolves through (naming a model explicitly bypasses the cooldown), and walk rejections surface in the transcript as fallback notes (live in the delegate tool block and trailing the result text) |
| `automode` | Auto permission-mode rules and circuit-breaker settings |
| `serve` | HTTP server bind, port, token path, scheduled triggers, and GitHub webhook triggers (auth is runtime state) |
| `gateway` | Deployment gateway HTTP listener: port (default 4748), bind (default 127.0.0.1), and `drainBudgetMs` (default 30000, how long the SIGTERM drain lets in-flight automation delegations settle before abandoning them; the listener closes first and leftovers are logged at the budget; `0` means immediate abandon, in-flight runs not awaited and the drain logs budget 0ms), consumed by `torus gateway --spec <path> --data <dir>` (both flags required; a missing flag exits 1 naming it). The agent spec's value tokens (`{env:VAR}`, `{data}`) are documented in the gateway reference (`docs/reference/gateway.md`) |
| `keywords` | Keyword rows injected into the system prompt |
| `permissionMode` | Default permission mode (top-level key, not an object) |
| `roster` | Delegation knobs: background execution, child session storage |

A section that is not a JSON object warns, names the section, and reads as unset. A config.json that cannot be parsed reads as an empty config with one warning, so every consumer degrades to its defaults instead of failing.

## Knob sections and environment variables

Single-value knobs live in their own sections (`ui`, `sessionTitle`, `guards`, `hashline`, `interactive`, `monitor`, `notify`, `commentChecker`, `team`, `reflection`, `approval`, `roster`, `wake`, `tracker`, `initiatives`, `toolchain`, `mesh`), one key each (the `tracker` section carries two: the env-backed `kind` and the config-only `issuesPath`); the environment-variables table below maps each env var to its config key. Knob precedence is env over config over default, and a config value of the wrong type is ignored, so the default applies.

`permissionMode` is a top-level scalar rather than a section: `"auto"` or `"default"` sets the default permission mode under `TORUS_PERMISSION_MODE` (the `--permission-mode` launcher flag sets the env var for one session). A defined env value decides its tier outright, even when unrecognized; the config key counts only when exactly `"auto"` or `"default"`, and `"bypass"` is refused with a warning (bypass is startup-only: sessions must be launched with the flag or env var, so it can never be a sticky default); anything else warns and is treated as unset.

Rows carrying a config key also read that key from the [unified config](#the-unified-config-file) (env still wins); the rest are env-only.

| Variable | Consumer | Purpose |
| --- | --- | --- |
| `TORUS_PI_BIN` | launcher | Explicit engine binary path (overrides `node_modules/.bin/pi`) |
| `TORUS_BOOTSTRAP` | launcher | `network` = bootstrap the payload's dependencies over npm instead of extracting the binary's bundled dependency tree (the default; binaries boot offline) |
| `TORUS_ROOT` | launcher → registry | Payload root override (source layout otherwise) |
| `TORUS_RUN_UID` / `TORUS_RUN_GID` | image entrypoint wrapper (not a torus process) | Declared run identity for a container started as root: with both set, the image's entrypoint appends a `torus-run` passwd entry for the uid when none exists (home from `HOME`, else `/tmp/torus-home`) and drops to it via setpriv before exec'ing `tini --` with the container command; exactly one of the two set exits nonzero naming the missing variable. Root without the pair and non-root starts ignore them |
| `TORUS_ENGINE` | launcher sets, ui reads | Engine tag (display) |
| `TORUS_ENGINE_BIN` | launcher sets, roster/engine-child read | Engine binary for child spawns |
| `TORUS_ENGINE_CHILD` | engine-child sets, worktrees + work read | Marks delegated children; gates worktree tool registration (internal) |
| `TORUS_RUN_LOG=<path>` | verdict reads, engine-child + auto set | Run-record file the child-callable `torus_verdict` tool appends its `<torus:verdict value="…" ts="…"/>` marker to: the delegation spawn designates the run's own log, and the automode gate one-shot stage designates a gate-scoped record file under the state directory (removed before each spawn so a previous attempt cannot outlive it). engine-child strips an inherited value when it spawns a child without an explicit record, so a verdict never lands on a foreign record; sessions without a record refuse the tool (internal: parent-designated, never user-set) |
| `TORUS_MEMORY_COMMIT=1` | memory sets, store pre-commit hook reads | Marks in-process git spawns on the memory store; agent-run commits are refused (internal) |
| `TORUS_HOME` | fsutil | Base dir for torus state (default `~/.torus`) |
| `TORUS_STATE_DIR` | fsutil | Exported in every torus process (main session, delegated children, team members): this project's state root, so skills, prompts, and bash commands use `$TORUS_STATE_DIR/…` instead of hand-derived dashed keys. Main sessions compute it from cwd (kept fresh); engine children treat the inherited value as authoritative (the dispatching session pins them to its root, so `$TORUS_STATE_DIR` paths and ledger appends land in the dispatching project even from a worktree cwd). Explicit-cwd resolution (sandbox hosts) always computes fresh, and delegation logs land in the dispatching session's root: a child running in another cwd never grows its own state dir. Tool output abbreviates state paths to `$TORUS_STATE_DIR/…` (`$TORUS_HOME/…` for other projects') via `displayPath` |
| `TORUS_SCRATCH_DIR` / `TORUS_SCRATCH_RETENTION_DAYS` | fsutil | Durable scratch root for agent work products (clones, intermediates that must survive a reboot): exported in every torus process (main session, delegated children, team members), so skills, prompts, and bash commands use `$TORUS_SCRATCH_DIR/…` instead of hand-derived temp paths. Defaults to `$TORUS_STATE_DIR/scratch`; an explicit override relocates it, and children inherit the value pinned to the dispatching project, like `TORUS_STATE_DIR`. Tool output abbreviates paths under it to `$TORUS_SCRATCH_DIR/…`. Ephemeral tooling temp is a different class: per-session scratch under `/tmp` (`mktemp`, `TMPDIR`) is unchanged and correct for that class. `TORUS_SCRATCH_RETENTION_DAYS` sets how many days a scratch entry may sit unused before the retention sweep removes it (default 14; `0` disables sweeping); the sweep is best-effort and conservative: an entry with any file newer than the cutoff stays (config: `fsutil.scratchRetentionDays`). It runs once per process after the first run settles, never on the session-start path, and at most once a day per scratch root (a stamp file inside the root records the last sweep) |
| `TORUS_TMUX=0` | tmux-panes | Disable delegation tmux panes |
| `TORUS_DELEGATE_BACKGROUND=0` | roster | Force delegation tools back to blocking even when called with `background: true` (config: `roster.delegateBackground`) |
| `TORUS_WAKE_COALESCE_MS=<ms>` | wake-gate | Idle-side wake debounce: wake markers queued while the session is idle (monitor fires, bg exits, background delegations, member wake-ups) hold up to N ms and flush as one batch (default 10000; `0` = instant flush) (config: `wake.coalesceMs`) |
| `TORUS_WAKE=0` | wake-gate | Disable the durable wake spool: undelivered wake markers (delegation results, bg exits, monitor fires) are appended to `$TORUS_STATE_DIR/wake-spool/<session>.jsonl` and delivered at the next session start (config: `wake.spool`) |
| `TORUS_CHILD_SESSIONS=<mode>` | engine-child (roster, team, ACP spawns) | Where delegated engine children persist their session transcripts. `separate` (default) redirects them to `$TORUS_STATE_DIR/child-sessions`, so pi's `/resume` (which lists the default per-cwd session dir) shows only interactive sessions; fleet transcripts and session search read that root too. `inline` keeps the historical behavior (children in the default dir, visible in `/resume`). `ephemeral` runs children with `--no-session`, so no transcript files exist and fleet live transcripts and session search lose them; unrecognized values fall back to `separate`. An explicitly exported `PI_CODING_AGENT_SESSION_DIR` always wins (children inherit it untouched) (config: `roster.childSessions`) |
| `TORUS_NOTIFY=0` | osnotify | Disable desktop notifications (config: `notify.enabled`) |
| `TORUS_PLATFORM` | platform | Force platform detection (`linux`/`darwin`/`win32`) for the extension load gate; invalid values warn and fall back to the host platform |
| `TORUS_GUARDS=0` / `TORUS_MAX_TOOL_OUTPUT` | guards | Disable guards / output truncation cap (default 16000) (config: `guards.enabled` / `guards.maxToolOutput`) |
| `TORUS_HASHLINE=0` / `TORUS_FMT_CMD` | hashline | Disable anchoring / post-edit formatter command (config: `hashline.enabled` / `hashline.fmtCmd`) |
| `TORUS_PATHMASK=0` | pathmask | Disable masked tool-header paths (config: `pathmask.enabled`) |
| `TORUS_MESH=0` | mesh | Disable the session-mesh receive surface: no socket binds, no registry entry is written, no hooks attach (config: `mesh.enabled`) |
| `TORUS_MESH_KIND=<kind>` | engine-child sets (delegation default), mesh reads | The mesh peer record's kind for engine children: delegation children default to `delegation`, team members pass `member`, serve-fired runs pass `serve` (interactive sessions are never engine children); engine-child strips an inherited value when it spawns a child without an explicit flavor, and a child without the env falls back to `delegation` (env-only: no config.json key) |
| `TORUS_TOOLCHAIN=0` | toolchain | Disable the `.tool-versions` toolchain support (off by default: unset keeps everything off; `0` disables; any other set value, including `1`, enables; config: `toolchain.enabled`). When on, the resolved toolchain directories lead the `bash` tool's `PATH` for the session, the cache variables `ASDF_DATA_DIR` (`<torus home>/asdf` unless already set), `GOPATH`, `GOMODCACHE`, `GOCACHE`, and `npm_config_cache` are added to `process.env` only where unset (delegated children inherit them), and missing toolchains are reported once per session |
| `TORUS_INTERACTIVE=0` | interactive | Disable `interactive_bash` overlay (config: `interactive.enabled`) |
| `TORUS_INTERACTIVE_DEBUG=<path>` | interactive | Append raw PTY chunks, emulator query responses, and child exit to a file (`interactive_bash` diagnostics for stalled flows) |
| `TORUS_MONITOR=0` | monitor | Disable monitors (config: `monitor.enabled`) |
| `TORUS_BG=0` | monitor | Disable background tasks (config: `monitor.bg`) |
| `TORUS_STATUSLINE_COST=0` | ui | Disable the session-cost statusline chip (config: `ui.statuslineCost`) |
| `TORUS_BANNER=0` | ui | Keep pi's built-in startup header instead of the torus banner (config: `ui.banner`) |
| `TORUS_TRUST_DIALOG_TIMEOUT_MS=<ms>` | ui | How long automode and sandbox approval dialogs wait before auto-denying (default 120000) (config: `ui.trustDialogTimeoutMs`) |
| `TORUS_TITLE_MODEL=provider/model` | session-title | Override the session-title generator model (default: the fast chain walked candidate-by-candidate, each try capped at 15s of stream silence with provider retries off, durable failures and quota/plan-limit errors marking the shared no-work cooldown while plain rate limits stay unmarked, then the session model; config: `sessionTitle.titleModel`) |
| `TORUS_TEAM_NOTIFY=0` | team | Disable the per-member idle/crash wake-up markers (result markers still render) (config: `team.teamNotify`) |
| `TORUS_TASK_STALE_MIN=<minutes>` | team | Stale-task threshold for `team_status`: an in_progress task under an idle member with no tasklist update for more than N minutes renders a read-only stale line (default 30; invalid values fall back to 30) (config: `team.taskStaleMin`) |
| `TORUS_COMMENT_CHECKER=0` / `TORUS_COMMENT_CHECKER_PROMPT` | comment-checker | Disable / override the challenge text (config: `commentChecker.enabled`; `TORUS_COMMENT_CHECKER_PROMPT` is env-only) |
| `TORUS_WORKTREES_ROOT` | worktrees | Worktree root override (default `$TORUS_HOME/worktrees`) |
| `TORUS_APPROVAL=0` | approval | Disable the trust-on-denial dialog (unmatched hosts deny; config: `approval.enabled`) |
| `TORUS_TRACKER` | tracker | Tracker kind: `github`, `local`, `off`, or empty to detect from the GitHub remote (config: `tracker.kind`) |
| `TORUS_TRACKER_SPACING_MS=<ms>` | tracker | Pin the wait between two GitHub writes of the tracker CLI, in whole milliseconds, 0 or more; unset keeps the built-in spacing (1,000 ms up to 50 wave tasks, 2,000 above) that respects GitHub's content-creation rate limit, and any other value exits 2 (env-only: no config.json key) |
| `TORUS_PERMISSION_MODE` | automode | Opt into LLM-classified bash auto-approval (`1`/`on`/`auto`; unset or `0`/`off`/`default` keeps the built-in gate; `bypass` disables every permission guard, startup-only) (config: top-level `permissionMode`) |
| `TORUS_INCOGNITO=1` | launcher sets (`--incognito`), memory + monitor + registry + incognito read | Run memoryless: idle reflection and dream consolidation gate off, manual `/reflect` refuses, and on session start and exit the project state dir loses its `logs`, `monitors`, `bg`, `reflect-state`, `plans`, `work`, `goal`, `todo`, and `wake-spool` dirs (child-session transcripts are kept: pi rewrites them live and the child-sessions layout already keeps them out of `/resume`). A run launched without the flag writes everything normally; the mode is per-session, never sticky config |
| `TORUS_FLASH=1` | launcher sets (`--flash`), models + model-fallback + roster read | Fast-tier-only session: every chain consumer resolves the primary tier as the fast tier (delegation walks, the in-session walker, team member bootstrap, `roster`, the `primary`/`fast` shorthands), an exact id outside the fast chain is rejected the way a credential-less model is, and each session (the lead, delegated children, team members) starts on the fast chain head, moving a model that sits off it; a config `fast` tier override applies (env-only: no config.json key); a bare `--flash` in the engine argv also selects the mode for a direct engine run the launcher never sees, and any `--flash=<value>` counts as the bare flag (the launcher extractor mirrors `--incognito`; the engine's own argv check is flash-specific) |
| `TORUS_PERMISSION_MODEL` | automode | Pin the permission classifier as `provider/model-id` (default: first available classifier, then the fast chain's first authed chat model, then the session model) |
| `TORUS_AGENT=<persona>` | delegation + team spawn set; engine children read | Carries the roster persona name of the session to engine children: the dispatched agent's name on the delegation paths (RPC and JSON), `spec.agent` for team members; set by the harness at spawn, not meant for hand-setting (env-only: no config.json key) |
| `TORUS_SANDBOX` / `TORUS_SANDBOX_WRITABLE` / `TORUS_SANDBOX_NET_ADD` / `TORUS_SANDBOX_NET_ONLY` / `TORUS_SANDBOX_DEFAULT` | sandbox | Per-command sandbox (`off` \| `ro` \| `full`, default **off**: `full`/`on`/`1` sandboxes agent bash, `ro`/`read-only` runs it with writes confined to the per-session tmp dir plus the scratch root and all network denied; unset runs unsandboxed unless `TORUS_SANDBOX_DEFAULT=full` or `TORUS_SANDBOX_DEFAULT=ro` opts the environment into a default-on tier; children of tiered personas default to their roster's sandbox tier (explicit `TORUS_SANDBOX`, `TORUS_SANDBOX_DEFAULT`, and the user policy `mode` all still win; the ci profile still forces `full`); unknown values fall back to the effective default with a notice; `full` confines writes to workspace+tmp+extras and restricts network to a curated exact-host allowlist of dev-workflow hosts, registries, GitHub incl. release assets, core toolchains, and `*.amazonaws.com`; in `ro` and `full` bash also cannot read the personal directories the `TORUS_SANDBOX_READ_DENY` row documents; under the ci trust profile the sandbox is forced on and cannot be disabled) / extra writable roots, colon-separated / comma-separated extra allowed hosts (exact-host; over-broad entries dropped) / comma-separated hosts replacing the curated allowlist / environment default for unset `TORUS_SANDBOX` (`full`/`on`/`1` enables `full`, `ro`/`read-only` enables `ro`; any other value is inert) |
| `TORUS_SANDBOX_READ_DENY` | sandbox | Colon-separated extra read-denied paths appended to the curated personal-directory deny list (`~/Desktop`, `~/Documents`, `~/Downloads`, `~/Movies`, `~/Music`, `~/Pictures`: sandboxed bash may not read them in `ro` or `full`; `~` expands to the home directory; an entry covering the session cwd, tmp, or the scratch root is dropped, so a repo living inside a denied directory keeps working); user settings `readDeny` appends, and a trusted project's `readDeny` appends additively (tightening only); `off`/`0` clears the curated list, the policy layers, and the additions (the only removal path) |
| `TORUS_REFLECTION=0` | memory | Disable idle reflection (config: `reflection.enabled`) |
| `TORUS_REFLECT_TURNS=<n>` | memory | Reflect after N settles since the last reflect (0 = idle-only; default 12) (config: `reflection.reflectTurns`) |
| `TORUS_DREAMING=0` | memory | Disable dream consolidation (config: `reflection.dreaming`) |
| `TORUS_THEME_DEBUG` | persona-theme | Theme debugging |
| `TORUS_SERVE=0` | serve | Kill switch: `torus serve` refuses to start (exit 1) |
| `TORUS_GATEWAY_BOOTSTRAPPED` | launcher | Marks the gateway subcommand's strip-types re-exec child so the re-exec cannot loop (internal) |
| `TORUS_AUTOMODE_PROFILE` | automode, sandbox | Trust profile for unattended runs: exactly `ci` (case-sensitive) selects the CI trust profile; unset or empty keeps everything as today; any other non-empty value is a resolution error announced at startup naming the value and the accepted set (env-only: no config.json key, so a repo checkout cannot weaken the posture) |

Under `TORUS_AUTOMODE_PROFILE=ci` every permission guard stays registered and the automode gate keeps judging bash, even with `TORUS_PERMISSION_MODE=bypass` set: the conflict is warned at startup and bypass is inert at the gate. The judge fails closed: an unavailable decision model (timeout, provider failure, unparseable output) blocks the command with an `[automode]` reason instead of running it unjudged, and a baked baseline deny floor blocks the egress and exfil verbs (curl, wget, nc, netcat, socat, ssh, scp, sftp, rsync, ftp, tftp, telnet), `git push`, and the npm, pnpm, and yarn publish commands ahead of user rules, so user allow entries cannot override it. The sandbox side forces mode `full` over an explicit `TORUS_SANDBOX=off`, `TORUS_SANDBOX_DEFAULT`, or user-policy mode while the additive knobs (`TORUS_SANDBOX_WRITABLE`, `TORUS_SANDBOX_NET_ADD`, `TORUS_SANDBOX_NET_ONLY`) keep working; when the sandbox cannot initialize, every bash call is blocked with a `[torus: sandbox]` reason naming the failure and read, edit, and write stay usable. The tools that run model-supplied commands outside the automode judgment and the sandbox, namely `interactive_bash`, `torus_monitor`, and `torus_bg`, are not registered under the profile, so the trust checks cannot cover them. An unrecognized value starts the session with the resolution error announced and the gate still judging, while the sandbox leaves its mode at its configured tier rather than forcing isolation on a typo.

The `tracker` section names the backend a spec is published to and the fifteen labels, in five groups, that its issues carry. The backend is implemented for GitHub via `gh` or as local markdown in the host repository, driven through one CLI. Kind labels say what a torus-created issue is, and execution labels what became of a task; publishing and syncing apply those two groups alone. State labels say where an issue sits in triage, and category labels what sort of work it is; only `state` applies them. Decision labels mark a decision task issue projected from an initiative and name its type; they are reserved for the initiative projection.

| Key | Shape |
| --- | --- |
| `kind` | `github`, `local`, `off`, or empty to detect from the `origin` remote; a GitHub remote needs zero configuration; a forced `github` without a GitHub `origin` is refused |
| `issuesPath` | `string`: the local backend's store root, repository-relative (default `docs/issues`); config-only, no env var; an empty value keeps the default, and an absolute path or one with a `..` component is refused with exit 2 |
| `labels` | Override object shaped `labels: { kind: { spec, task }, execution: { gap }, state: { needs-triage, needs-info, ready-for-agent, ready-for-human, wontfix }, category: { bug, enhancement }, decision: { decision, research, prototype, grilling, task } }`; a group present in the user file wins whole over the project file, an invalid or duplicated name falls back to the defaults with a warning, and a kind override spelled with the retired `ticket` key is read as `task` with one warning. Defaults, in that order: `torus:spec`, `torus:task`, `torus:gap`, `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`, `bug`, `enhancement`, `torus:decision`, `torus:decision/research`, `torus:decision/prototype`, `torus:decision/grilling`, and `torus:decision/task` |

The triage commands address an issue by number or as a published task issue. `state` sets the issue's state label and, with `--category`, its category label; every other label of the same group comes off. `brief` posts a file as one comment under an AI disclaimer. `init` creates any label of the resolved vocabulary that the repository lacks, with the vocabulary's color and description, and prints `labels ensured <n>`: `labels ensured 15` under the defaults, and `labels ensured 0` on the local backend, which keeps no labels.

The `initiatives` section names where the initiative files of the torus-initiative workflow live. It is config-only, with no env var: the skill's create and sync verbs resolve the directory like any knob (user file over project file over the default).

| Key | Shape |
| --- | --- |
| `path` | `string`: repository-relative directory of the initiative files (default `docs/initiatives`, so an initiative is `<path>/<slug>.md`); an empty value keeps the default, and an absolute path or one with a `..` component is refused |

## Files under the torus home

Two files under the torus home are configuration; the rest of the directory is state torus mints as it runs.

`config.json` is the unified config file (above). `acp.json` under `TORUS_HOME` (default `~/.torus`) declares external ACP-speaking agents as delegatable children, which the [ACP transport section](extensions.md#acp-transport-extensionsacp) of the extension reference consumes. Shape `{"agents": {"<name>": {"command": "…", "args": […], "env": {"KEY": "value"}}}}`; `args` defaults to `[]`, and `env` is merged over the inherited child environment. An absent file means no ACP agents and the engine delegation path is untouched. Malformed JSON, a non-object root, or a bad entry warns on stderr and skips only that entry.

Name resolution: an exact name match in `acp.json` **wins over a roster agent** of the same name. The requested name is looked up there before the roster, and a name resolving nowhere is rejected naming both the roster agents and the configured ACP agent set (`torus_roster` and the roster section of the system prompt list configured ACP agents too).

The remaining files are behavior side-effects, state rather than config: torus writes them as it runs, and nothing reads them back as settings.

| Path | Holds |
| --- | --- |
| `~/.torus/serve/auth.json` | The serve bearer token, minted at first start ([docs/reference/serve.md](serve.md)) |
| `~/.torus/serve/triggers-state.json` | Per-trigger `lastFired` times, webhook secrets, and driver-class last-plan artifacts ([docs/reference/serve.md](serve.md)) |
| `$TORUS_STATE_DIR/sandbox-hosts.json` | Hosts approved "Always allow (this project)" in the sandbox trust dialog (`$TORUS_STATE_DIR` is the per-project state root under `~/.torus/state/`) |
| `~/.torus/teams.json` | The global team index: team id to project key |
| `~/.torus/memory/` | The git-backed memory store |
| `~/.torus/runs/` | One JSON run record per run (delegations and team members), keeping runs fleet-visible across processes and sessions; running records are count-capped (oldest first), finished records are pruned by age and kept 7 days |
| `$TORUS_STATE_DIR/child-sessions/` | Session transcripts of delegated engine children (default `TORUS_CHILD_SESSIONS=separate`); transcripts sit directly under the root, resumable with `pi --session-dir <root> --session-id <id>`. `scripts/migrate-child-sessions.mjs` relocates pre-existing child sessions out of pi's default session dir: ids come from delegation/team logs across every state root, and its `--unnamed` pass also moves sessions torus never named (children carry no name; named sessions are interactive). Forks (`parentSession`), anything modified within the hour, and named sessions always stay; dry-run unless `--apply` |

## The session mesh

The mesh extension gives each session a receive surface for same-project peers: a Unix-socket listener plus a per-project registry of who is listening. `TORUS_MESH=0` (config: `mesh.enabled`) disables the entire surface: nothing binds, nothing registers, and no hooks attach. The knob reads env over the user config file over the default (on); it is not project-readable, so a checked-in repo cannot turn a listener on.

The listener binds `<torusHome>/mesh/sockets/<sessionId>.sock` in an owner-only (0700) directory. Sockets live under the torus home rather than the project state dir because a socket path must fit the kernel's 108-byte `sun_path` limit, and the dashed project-state keys (`--var-home-…-torus--`) overflow it routinely; a flat per-home sockets directory keeps every path short. The registry (`mesh/registry.json`) and the mesh secret (`mesh/secret`, 0600) live in the project state dir (`$TORUS_STATE_DIR/mesh/`) because they describe that project's sessions; the secret mints on first use and is shared by every session of the project.

Connections speak one JSON frame per line. The first line must be an `auth` frame carrying the project secret, compared in constant time, and it must arrive within a fixed per-line read timeout. A missing, malformed, over-size, or late first line is refused (the ack names the reason) and the connection ends without any injection. A valid token delivers: the next frame's text is injected into the session through the engine's steer delivery and the ack reports `delivered`. Frames are capped at a fixed byte size before decode, and a per-session burst cap (a fixed count over a fixed rolling window, shared across the connections a listener serves) refuses messages past the limit, so a runaway sender backs off instead of flooding the session, and reconnecting for every message buys no fresh budget. Idle-notify subscriptions ride the same protocol: a `subscribe-idle` frame carries the requester's identity and the watched session records it in a sidecar keyed to that peer; on its next settle or shutdown the watched session fires exactly one notice per subscriber to the requester's socket, and entries older than a fixed TTL are swept and never fire.

## Project-level configuration

A project-level `.torus/config.json` in the session's working directory is read with the same tolerance and may set exactly the knob sections `ui`, `sessionTitle`, `guards`, `hashline`, `interactive`, `monitor`, `notify`, `commentChecker`, `team`, `reflection`, `tracker`, and `initiatives`, plus the automode section's `deny` and `ask` keys. `approval` is a knob section but deliberately not project-readable: a checked-in repo must not be able to silence the trust dialog. Knob precedence is env over the user file over the project file over default; the automode contribution is a tightening-only union (project `deny`/`ask` entries add to the user's rules, never replace them). Every other top-level key in the project file, and any widening automode key (`allow`, `environment`, `hardDeny`, `softDeny`, `softDenyExceptions`, `classifyAllShell`), is refused with one warning: a checked-in repo must not be able to widen its own permissions, redirect model traffic, inject prompt keywords, or opt sessions into automode. `torus config status` reports the project file's readable sections and refused keys. The local tracker backend keeps its store in the host repo at `tracker.issuesPath` (default `docs/issues/`), committed with the work, and the initiative files live at `initiatives.path` (default `docs/initiatives/`); `.torus/` holds torus runtime state, never tracker content.

Instructions and skills are project-level too: torus reads the `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md` chain per directory (see [docs/guides/instructions.md](../guides/instructions.md)), and project skills drop into `.agents/skills/` (see [docs/reference/skills.md](skills.md)).

## The `torus.sandbox` file policy

Sandbox behavior is file-configured through pi settings files, layered under the env-only `TORUS_SANDBOX*` knobs the [sandbox section](extensions.md#sandbox) documents. The policy lives under `"torus" → "sandbox"` inside those files; everything else in them is ignored.

| Key | Shape |
| --- | --- |
| `mode` | `"off"` or `"full"` |
| `writable` | Extra writable roots |
| `hosts` | `add`, `only`, and `deny` host lists |
| `credentials` | `files` and `envVars` to mask inside the sandbox |
| `exempt` | Commands exempt from sandboxing |
| `env` | Env vars to set inside the sandbox |
| `sign.relay` | Boolean: relay ssh commit signing through the host agent |

Two layers read the policy:

- **User layer**: `settings.json` under `$PI_CODING_AGENT_DIR` (default `~/.pi/agent`), read unconditionally.
- **Project layer**: `.pi/settings.json` in the working directory, read only for a trusted project, and additive-only: it may contribute `writable`, `hosts.add`, `hosts.deny`, `env`, and `sign.relay`. `mode`, `exempt`, `hosts.only`, and `credentials` are refused with a poison notice naming the key and the file: a committed file must not be able to weaken the sandbox. Project `env` keys never shadow user keys.

## Engine config surfaces

Engine-owned configuration torus users can ride directly; behavior follows the engine's docs (`mcp.md`, `models.md`, and the engine changelog under `node_modules/@earendil-works/pi-coding-agent/`). torus's own code touches none of it, with one exception: the `ui` extension reads `quietStartup` when it paints the startup banner.

| Surface | What it gives |
| --- | --- |
| Project MCP overrides | A file-configured server (project `.pi/mcp.json`, read only after project trust; user-level `~/.pi/agent/mcp.json` likewise) takes precedence over torus's in-session `registerMcpServer` registrations: context7 and grep_app can be replaced or disabled per-project without code; `/mcp` lists the overridden registration and `/reload` picks up file changes |
| MCP OAuth `clientRegistration: "cimd"` | Identifies pi by its Client ID Metadata Document on pi.dev instead of dynamic client registration, for authorization servers that allow-list clients by that URL; cannot be combined with `clientId` or `clientName` |
| `samplingParamsByThinkingLevel` | models.json per-model map of sampling parameters keyed by pi thinking level (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), merged over the model's `samplingParams` per key; applies only to the `openai-completions`, `openai-responses`, and `azure-openai-responses` APIs. The engine's built-in GLM catalog entries set none, so a user-supplied entry has full effect |
| Azure provider rename | The engine renamed `azure-openai-responses` to `azure` (engine changelog 1.0.3, inside torus's pin): rename the provider key in `auth.json`, `models.json`, and `settings.json` (`defaultProvider`, `enabledModels`, `modelThinkingLevels`); `AZURE_OPENAI_*` env vars are unchanged |
| `quietStartup` | A `~/.pi/agent/settings.json` key the `ui` extension honors: `true` silences the startup banner, and the string `"header"` keeps the header row while hiding the loaded-resources details (`TORUS_BANNER=0` restores pi's built-in header instead) |
| `.pi/lsp-client.json` | Custom LSP server declarations for the [pi-lsp-client section](extensions.md#pi-lsp-client) of the extension reference |
| `models.json` endpoints | The engine's own model-endpoint declarations under `~/.pi/agent/models.json`; delegated children rely on them, since they spawn without torus's provider registrations |

## CLI and in-session inspectors

The launcher owns these surfaces and intercepts each before the pi passthrough: the process is the surface, never an engine session.

| Surface | Purpose |
| --- | --- |
| `torus serve` | Authenticated HTTP server over the delegation core; routes and auth live in [docs/reference/serve.md](serve.md) |
| `torus acp-agent` | ACP v1 agent over stdio for editors; see the [ACP agent section](serve.md#acp-agent-torus-acp-agent) of docs/reference/serve.md |
| `torus config status` | Reports the unified config's effective state (below) |
| `torus --permission-mode auto\|default\|bypass` | Sets `TORUS_PERMISSION_MODE` for one session; bypass disables every permission guard and is startup-only |
| `torus --flash` | Fast-tier-only session: sets `TORUS_FLASH` for one session; every chain resolves as the fast tier and the session starts on its head |
| `torus --version` (`-v`) | Prints torus and engine versions |

`torus config status` prints one line per registered section with its effective source (`config.json` or `default`), one line per config.json key the registry does not know, and the project-level file's report: its readable sections and any refused ones.

In session, slash commands inspect the same surfaces: [`/doctor`](extensions.md#doctor) for extension health, [`/automode`](extensions.md#automode) for the live permission mode and rules, [`/login`](extensions.md#providers) for provider authentication, and [`/mcp`](extensions.md#mcp) for MCP server status, including file-configured overrides.

Schemas for what you can extend live next to their surfaces: agent frontmatter in [docs/reference/agents.md](agents.md), skill manifests in [docs/reference/skills.md](skills.md), and the pi-package manifest in [docs/guides/pi-packages.md](../guides/pi-packages.md).
