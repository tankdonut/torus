# Documentation index

Torus documentation is grouped by audience. `docs/SCOPE.md` sets the bar for what belongs here, `docs/adr/` records architectural decisions, and `docs/agents/tracker.md` is the issue-tracker entry point.

## Guides

Task-oriented pages, read start to finish.

| Document | Purpose |
| -------- | ------- |
| [getting-started](guides/getting-started.md) | Install torus, run a first session, delegate a first task |
| [auto](guides/auto.md) | The `torus auto` unattended driver: stages, gates, flags |
| [updating](guides/updating.md) | What 0.x versions promise; upgrading and rolling back |
| [troubleshooting](guides/troubleshooting.md) | Doctor, kill switches, common failure modes |
| [instructions](guides/instructions.md) | How AGENTS.md files are discovered and loaded |
| [pi-packages](guides/pi-packages.md) | Installing torus as a pi package |
| [skills-guide](guides/skills-guide.md) | When to reach for each packaged skill |

## Reference

Lookup material for daily use.

| Document | Purpose |
| -------- | ------- |
| [extensions](reference/extensions.md) | Every extension, tool, slash command, and env var |
| [configuration](reference/configuration.md) | Config sections, knobs, environment variables, file policy |
| [serve](reference/serve.md) | The authenticated HTTP surface: routes, tokens, webhooks |
| [skills](reference/skills.md) | The Agent Skills standard the skills directory follows |
| [agents](reference/agents.md) | The `agents/*.md` roster-file contract |
| [writing-agents](reference/writing-agents.md) | Authoring roster agents: schema, markers, checklist |

## Deploy

Running torus as a service.

| Document | Purpose |
| -------- | ------- |
| [container](deploy/container.md) | The prebuilt GHCR image: contents, tags, running it |
| [kubernetes](deploy/kubernetes.md) | The Helm chart: torus serve and the kagent Harness |

## Contributor

Process and contracts for changing the repo.

| Document | Purpose |
| -------- | ------- |
| [style](contrib/style.md) | The documentation writing rubric |
| [release-workflow](contrib/release-workflow.md) | Versioning, changelog semantics, the release steps |
| [smoke-checklist](contrib/smoke-checklist.md) | Manual TTY smoke procedures |
| [machine-contracts](contrib/machine-contracts.md) | Stage signals the planning loop parses |
| [internals](contrib/internals.md) | Payload layout and upstream ledger |

## Bench

Machine-generated and machine-checked overhead reports.

| Artifact | Purpose |
| -------- | ------- |
| [efficiency](bench/efficiency.md) | Method and results: harness-layer overhead vs stock pi |
| [efficiency.html](bench/efficiency.html) | Rendered report (regenerated, never hand-edited) |
| [bench-records.json](bench/bench-records.json) | Run history (regenerated, never hand-edited) |
