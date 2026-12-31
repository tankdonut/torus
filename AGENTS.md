# Agent Instructions

## Commands

| Task | Command |
| ------ | --------- |
| Test one file | `node --experimental-strip-types --import ./tests/resolve-ts-hook.mjs --test tests/hashline.test.mjs` |
| Test all | `npm test` |
| Build the site | `npm run site:build` |
| Typecheck | `npm run typecheck` |
| Lint/format one file | `npx biome check extensions/hashline/index.ts` |
| Lint all | `npm run lint` (biome + markdownlint) |
| Auto-fix lint+format | `npm run lint:fix` |
| Full gate | `./make.sh check` (typecheck + lint + test + smoke) |
| Run the in-image dev gate | `./make.sh dev-gate` |
| Build binary | `./make.sh build` |
| Generate the payload-native lock (needs the npm registry) | `node scripts/generate-payload-lock.mjs` |
| Pack the embedded dependency tree (needs the npm registry) | `node scripts/pack-payload-tree.mjs` |
| Build container image | `./make.sh image` |
| Test container image | `./make.sh image-test` |
| Build the kagent harness image | `./make.sh harness` (the torus image plus the adapter binary; positional tag, `TORUS_IMAGE` overrides the base) |
| Test the kagent harness adapter | `./make.sh harness-test` (Go vet and tests of `adapters/kagent`) |
| Resolve the published kagent harness image | `./make.sh harness-image` (prints `ghcr.io/tankdonut/torus-kagent@<digest>` for a published tag; the tag defaults to the package.json version) |
| Overhead bench (spawns engine, costs tokens) | `npm run bench:overhead` |
| Startup bench (spawns engines, no tokens) | `npm run bench:startup` |
| Per-turn FS microbench (no engine spawn) | `npm run bench:fs` |
| Lint the Helm chart | `helm lint --strict --quiet deploy/helm/torus` |
| Publish the Helm chart to `tankdonut/charts` | Automatic at a release tag; by hand, `gh workflow run ci.yml --ref main` (the `chart` job, which needs the `CHARTS_DEPLOY_KEY` repository secret) |
| Test the chart (renders it; skips without helm) | `node --experimental-strip-types --import ./tests/resolve-ts-hook.mjs --test tests/helm-chart.test.mjs` |

## Layout

| Area | Purpose | Entry point |
| ------ | --------- | ------------- |
| `extensions/` | All source: one extension dir each plus shared modules | `extensions/registry.ts` |
| `agents/` | Roster persona prompts (frontmatter: name/description/chain; children add `tools:`, session personas `mode:`; schema in `docs/reference/agents.md`) | `agents/leader.md` |
| `skills/` | Packaged skills: a `SKILL.md` per dir, may also ship assets (`assets/`, `bin/`; torus-research ships a report renderer) | `skills/torus-spec/SKILL.md` |
| `tests/` | `node:test` suites (`.test.mjs`) + TS import hook | `tests/resolve-ts-hook.mjs` |
| `runtime/bin/` | Launcher that spawns the pinned pi engine | `runtime/bin/torus.mjs` |
| `scripts/` | Bench framework, binary build + payload-bake scripts | `scripts/bench.mjs` |
| `docs/` | Reference docs (`docs/reference/extensions.md` and `docs/reference/configuration.md`, coverage-tested; `docs/reference/agents.md`, agent-file contract + enforcement; `docs/contrib/style.md`, the writing rubric both linters enforce; `docs/contrib/smoke-checklist.md`, manual TTY smokes) | `docs/reference/extensions.md` |
| `site/` | Astro static site deployed to GitHub Pages (own commands and rules) | `site/AGENTS.md` |
| `deploy/` | Deployment manifests, one directory per platform; `deploy/helm/torus` is the Helm chart (the `torus serve` deployment plus optional kagent Harness registration) | `deploy/helm/torus/values.yaml` |
| `adapters/` | External harness adapters, one Go module each; `adapters/kagent` is the kagent Harness adapter (`./make.sh harness` builds its image) | `adapters/kagent/cmd/kagent-torus/main.go` |

## External References

| Need | File |
|------|------|
| Install, env config, extension composition, personas | `README.md` |
| Releases, versioning, bump rules, changelog semantics | `docs/contrib/release-workflow.md` |
| Mechanical coding and testing rules, with the failure modes behind them | `docs/contrib/code-conventions.md` |
| Project vocabulary, and the reasons behind its hard-to-reverse decisions | `GLOSSARY.md`, `docs/adr/` |
| Issue tracker: backend, label vocabulary lookup, task issue conventions | `docs/agents/tracker.md` |

@docs/agents/tracker.md

## Conventions

- Go test fixtures that fake a binary must put the fixture directory on the parent process's PATH before spawning: `os/exec` resolves `argv[0]` from the parent's PATH, not the child's `cmd.Env`.

- Quality gates: Biome lint/format (`biome.json`) + strict `tsc --noEmit` + `node:test`, enforced by husky pre-commit (typecheck + lint + test); CI (`.github/workflows/ci.yml`) runs lint + typecheck + smoke + the Helm chart gate.
- Bracket member access (`process.env["X"]`) is the repo convention (`useLiteralKeys` is off in `biome.json`); regexes matching ANSI/OSC control sequences are intentional (`noControlCharactersInRegex` off).
- TypeScript is type-stripped at runtime (`--experimental-strip-types`), never compiled; `tsconfig.json` is `noEmit`; keep imports runtime-resolvable ESM; relative imports name the `.ts` file directly (`tests/import-specifiers.test.mjs` enforces this).
- A new extension loads only after it is added to the `pi.extensions` array in `package.json`.
- A change that adds, renames, or removes a config section, knob, or `TORUS_*` env read ships with its `docs/reference/configuration.md` coverage in the same PR; `tests/docs-coverage.test.mjs` enforces presence of every registered section and knob there.
- `dist/` is wiped and regenerated by `scripts/build-binary.sh`: never hand-edit.
- `.npmrc` is agent-blocked by `cc-safety-net` by design; humans create it via `./make.sh npmrc`.
- The Helm chart's `version` and `appVersion` both follow `package.json` through release-please (`extra-files`): never bump either by hand. The chart is published to `tankdonut/charts` at a release tag.
- The Helm chart's real check is `helm lint --strict` plus the render tests: Biome skips `deploy/**/templates` and YAML language-server errors on it are false positives, because the files are Go-template text. `Chart.yaml` `appVersion` follows `package.json` through release-please (`extra-files`): never bump it by hand.
- Guarded writes and reads: bare `cat`/`head`/`tail` of an absolute path is blocked: use the read tool; overwriting an existing similar file via `write` is blocked: use `edit` (`extensions/guards/index.ts`).
- A change that reshapes a TUI surface the site screenshots (statusline, fleet browser, editor chrome, theme palette) re-runs `npm run -w site capture` in the same PR and commits both theme variants; `site/AGENTS.md` owns the details.
- The engine is pinned in `package.json` (`@earendil-works/pi-coding-agent`); `TORUS_PI_BIN` overrides the binary path.
- Repo docs (README, CONTRIBUTING, docs/) make no hand-written numerical claims that duplicate a machine source of truth: tool/skill/agent counts, version floors, model context sizes. They go stale silently; reference the authoritative file (`package.json`, `agents/`, `docs/reference/extensions.md`) instead. Benchmark numbers pasted into `docs/bench/efficiency.md` are the machine's report and stay exempt from this rule; the file itself is hand-maintained and follows `docs/contrib/style.md` like any other page. Truly regenerated output (`docs/bench/efficiency.html`, `docs/bench/bench-records.json`, `CHANGELOG.md`) is never hand-edited.
- Changes that can shift delegation overhead (child system prompts, the canonical extension set, anything that grows what a spawned engine loads) carry a before/after comparison in the PR using the matching instrument: `npm run bench:overhead` for token/cost, `npm run bench:startup` for cold-start wall time, `npm run bench:fs` for per-turn filesystem ops (`scripts/bench/`); the overhead bench's run history lives in `docs/bench/bench-records.json`, and the after run's `--json` record (see `scripts/bench.mjs`) is the comparison's evidence and lands with the change.

## Commit convention

Commit subjects are release-mechanical: release-please maps them to version bumps and changelog entries. `feat:` lands under Features and bumps the minor, `fix:` lands under Bug Fixes and bumps the patch, `!` or a `BREAKING CHANGE:` footer is breaking (minor while 0.x via `bump-minor-pre-major`, major after 1.0), and `chore:`, `ci:`, `docs:`, `test:` bump nothing. Subjects may carry a Conventional Commits scope after the type, e.g. `feat(extensions/hashline):` or `fix(agents):`; the full subject-to-effect table is in [docs/contrib/release-workflow.md](docs/contrib/release-workflow.md).

- Scopes never change the bump: `feat(extensions/hashline):` bumps exactly like `feat:`. Use `area/name` when the change stays inside one item of an area (`fix(extensions/hashline):`, `feat(agents/leader):`), the bare area when it spans the area (`fix(agents):`, `chore(tests):`), and no scope for cross-cutting changes. Scope names copy the repo's directory segments (`extensions`, `agents`, `skills`, `tests`, `runtime`, `scripts`, `docs`, `deploy`, `adapters`) so each area keeps one spelling; `deps` is reserved for dependency bumps (engine pins land as `feat(deps):`, below).

- Docs follow `docs/contrib/style.md`; `tests/docs-style.test.mjs` enforces its mechanical rules (banned filler, prose em dashes, retired keywords, link resolution, README quickstart ordering) and markdownlint enforces the structural ones via `npm run lint`. Dispatches for prose work pass the `technical-writing` skill. Exemptions: `CHANGELOG.md` (release-please output) and non-markdown regenerated artifacts (`docs/bench/efficiency.html`, `docs/bench/bench-records.json`). `docs/bench/efficiency.md` is hand-maintained and fully in purview; only its pasted bench numbers are exempt from the no-hand-written-numbers rule.
- Engine-pin bumps (`@earendil-works/pi-*` in `package.json`) land as `feat(deps):` (every shipped binary carries the pin, so they are user-visible). Renovate applies this automatically (`renovate.json` `packageRules`); hand-bumped pins keep the same subject. Engine-pin bumps also require the release-workflow env-audit step before merge: re-run `tests/env-hygiene.test.mjs` and re-verify the engine's `.env` autoload behavior (`docs/contrib/release-workflow.md`).
- Squash-merges keep the PR title verbatim as the commit subject; get the subject right at merge time.
- No spec coordinates (wave/task numbers, spec stems, ledger paths) in commit messages or code comments; history reads as the repo's own work.
