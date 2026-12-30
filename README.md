# torus

A multi-agent coding harness on the pinned stock [pi](https://github.com/earendil-works/pi) engine: a lead session that delegates to a roster of specialist agents (builder, critic, explorer, librarian, reviewer, …) with live visibility into everything they do.

torus owns the harness layer: roster, delegation, ambient UI, memory. The engine beneath it is a pinned, replaceable dependency.

## What you get

- **Delegation & teams**: hand work to any agent with `/<agent> <task>`, or let the session delegate into parallel fan-outs, sequential pipelines, and persistent teams with shared tasklists that survive restarts.
- **Live visibility**: every delegation opens a tmux pane tailing what the agent does, live statusline entries, and **alt+t**, a fleet browser with live transcripts. Steer (`s`) or stop (`x`) a running agent mid-run.
- **Persistent memory**: git-backed notes injected into future sessions; `/reflect` distills a session into durable memory, and `/goal` pins a standing objective.
- **Personas**: the main session itself runs as any roster agent (**alt+p** to cycle); every agent is both a persona and a delegatable child.
- **Open-standard skills**: skills follow the [Agent Skills](https://agentskills.io) standard, so they work in Claude Code and Codex unchanged; external skills drop into `~/.agents/skills/`.
- **Guards by default**: context-integrity guards, credential redaction in delegation logs, and a read-only dreamer for memory writes; the full threat model is [SECURITY.md](SECURITY.md).

## The workflow

torus drives work through six verbs, in this order: issue triage -> initiative -> plan -> publish -> execute -> retro.

- **Issue triage**: sorts raw inbound issues onto state and category labels with [torus-triage](docs/guides/skills-guide.md#torus-triage).
- **Initiative**: sequences one long-horizon effort as one committed initiative file at `docs/initiatives/` with [torus-initiative](docs/guides/skills-guide.md#torus-initiative).
- **Plan**: sizes one initiative item with [torus-spec](docs/guides/skills-guide.md#torus-spec).
- **Publish**: projects specs and initiatives onto the tracker backend with [torus-publish](docs/guides/skills-guide.md#torus-publish).
- **Execute**: builds claimed task issues with [torus-execute](docs/guides/skills-guide.md#torus-execute).
- **Retro**: learns from the run with [torus-retro](docs/guides/skills-guide.md#torus-retro).

The tracker is the backend for the workflow's artifacts: spec issues, task issues, and initiative issues. It is implemented for GitHub via `gh` or as local markdown under the configured store path, driven through one CLI.

Automation beyond the six verbs is documented behavior, not open-ended. `torus auto` runs plan -> gate -> execute unattended ([docs/guides/auto.md](docs/guides/auto.md)); a scheduled serve fire picks published task issues off the frontier ([docs/reference/serve.md](docs/reference/serve.md)).

## Quickstart

**As a pi package**: you need [pi](https://github.com/earendil-works/pi) installed first; its README covers installation. Then one command loads the full extension pack, skills, and agent roster, with no clone and no build:

```sh
pi install git:github.com/tankdonut/torus@vX.Y.Z
```

Launcher-only surfaces (`torus serve`, `torus acp-agent`) are not part of this mode; see [docs/guides/pi-packages.md](docs/guides/pi-packages.md).

**As a single binary**: download `torus-<os>-<arch>` from [releases](https://github.com/tankdonut/torus/releases), make it executable, and run it. Node must be on your `PATH`; npm is not. The first launch boots offline, extracting the embedded payload and dependency tree (pinned engine included) into `~/.torus/runtime`:

```sh
chmod +x torus-<os>-<arch> && ./torus-<os>-<arch>
```

**In a container** (full toolchain, no host install):

```sh
docker run --rm -it -v "$PWD:/workspace" ghcr.io/tankdonut/torus
```

**From source** (contributor path). You need Node >= 22.12. Platform support is declared per extension, so on other platforms unsupported extensions skip loading with a notice instead of failing later; see [docs/reference/extensions.md](docs/reference/extensions.md). tmux is optional, since delegation panes only appear inside tmux:

```sh
git clone https://github.com/tankdonut/torus.git && cd torus
./make.sh npmrc      # one-time: writes the dev-only .npmrc (agents are blocked from writing it; it never ships)
npm install
./runtime/bin/torus.mjs
```

All paths need provider auth on first run. `/login zai` signs in to the built-in Z.ai provider (GLM models). `/login radius` signs in to [Radius](https://radius.earendil.com/docs), Earendil's hosted catalog, which serves the same GLM models. In containers, mount credentials read-only or pass an API key instead; see [docs/deploy/container.md](docs/deploy/container.md).

## Verifying artifacts

Each release ships `sha256sums.txt` and per-asset attestation bundles alongside the binaries. To check a download, fetch `sha256sums.txt` from the same release and run, from the download's directory:

```sh
sha256sum -c --ignore-missing sha256sums.txt
```

The sums file covers every platform; `--ignore-missing` skips the binaries you did not download. With the GitHub CLI (`gh`) installed, verify the binary's build provenance:

```sh
gh attestation verify torus-<os>-<arch> --repo tankdonut/torus
```

The container image carries build provenance as well. The image's `X.Y` and `X.Y.Z` tags are immutable once pushed; pin one of those, or a digest, instead of `latest`.

npm is not a distribution channel: the `torus` name on the npm registry belongs to an unrelated, dormant project.

## First five minutes

Open with `/roster`, then delegate something small and watch it in the tmux pane and the **alt+t** fleet view. In a repository's first session, type `/setup` to see what the workflow needs. The walkthrough lives in [docs/guides/getting-started.md](docs/guides/getting-started.md).

## Permission modes

torus starts guarded in default mode; automode adds an opt-in classifier for unattended work, and bypass disables every guard for one deliberate launch. The modes, the rules example, and the narrative live in [docs/guides/getting-started.md](docs/guides/getting-started.md).

## Session mesh

Sessions of the same project can send each other text over the session mesh. Each live session advertises itself in the project's mesh registry and listens on a Unix socket, so the others can discover it and write to it. Inside a session, the `torus_peers` tool lists the live peers and `torus_message` sends them text. From any terminal, `torus message <session> <text>` delivers a message to a live session, and `/send <session> <text>` does the same from a session's input box.

Set `TORUS_MESH=0` (config: `mesh.enabled: false`) to turn the whole surface off: nothing binds, nothing registers, and no tools or commands appear. The wire protocol and the socket paths are documented in [docs/reference/configuration.md](docs/reference/configuration.md).

## Configuration

User-level configuration lives in one file, `~/.torus/config.json` (`config.json` under `TORUS_HOME` when set). Every section, knob, env var, and config-adjacent file is documented in [docs/reference/configuration.md](docs/reference/configuration.md). Run `torus config status` to see each section's effective source, including a project-level `.torus/config.json`.

## Where to go next

| Want | Read |
| --- | --- |
| First run to first delegation | [docs/guides/getting-started.md](docs/guides/getting-started.md) |
| Prepare a repository for the workflow | [docs/guides/getting-started.md](docs/guides/getting-started.md#prepare-a-repository) |
| Install as a pi package (extension pack) | [docs/guides/pi-packages.md](docs/guides/pi-packages.md) |
| Every configuration knob and file | [docs/reference/configuration.md](docs/reference/configuration.md) |
| Every tool, command, and env var | [docs/reference/extensions.md](docs/reference/extensions.md) |
| Machine signals for driving the planning loop | [docs/contrib/machine-contracts.md](docs/contrib/machine-contracts.md) |
| The unattended plan → gate → execute → lens driver | [docs/guides/auto.md](docs/guides/auto.md) |
| The agent contract (add an agent) | [docs/reference/writing-agents.md](docs/reference/writing-agents.md) |
| Skills import/export | [docs/reference/skills.md](docs/reference/skills.md) |
| Container usage and flags | [docs/deploy/container.md](docs/deploy/container.md) |
| Run torus on Kubernetes: the Helm chart and the kagent Harness | [docs/deploy/kubernetes.md](docs/deploy/kubernetes.md) |
| Harness overhead vs stock pi | [docs/bench/efficiency.md](docs/bench/efficiency.md) |
| Releases and versioning | [docs/guides/updating.md](docs/guides/updating.md) |
| Threat model and guards | [SECURITY.md](SECURITY.md) |

## Developing torus

PRs welcome, especially new agents and skills (both drop-in). [CONTRIBUTING.md](CONTRIBUTING.md) covers the gate and PR mechanics; [AGENTS.md](AGENTS.md) has the full layout and conventions. `./make.sh check` is the full gate.

## Security & license

torus runs an agent with file, shell, and network access on your machine. Read [SECURITY.md](SECURITY.md) before pointing it at untrusted repositories. MIT, see [LICENSE](LICENSE).
