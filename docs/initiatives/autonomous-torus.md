# Initiative — torus as a fully autonomous engineer

Created: 2026-11-12
Status: active

Destination: torus operates end-to-end as an autonomous engineer on this repo — PRs
arrive and get reviewed, gated, and merged without human turns on scoped lanes;
humans hold release-critical checkpoints; the issue → plan → gate → execute → lens →
PR → merge loop runs unattended where allowed. Research basis:
$TORUS_STATE_DIR/research/2026-11-12-autonomous-torus/REPORT.md (104 sources).

Scope: GitHub Actions CI integration (pull_request event class), the torus trust
stack (automode/sandbox/approval), the loop skills' machine contracts, a merge plane
with token isolation, and an unattended driver entry. Repo-native constraints honored
(squash-title release mechanics, engine-pin + release-please lanes stay manual).

Non-goals: making bot approvals count as human review (gh-aw posture: never); running
untrusted code in credentialed jobs (pull_request_target + fork-head checkout);
automating engine-pin PRs, release PRs, or 1.0.0; merge queues (unavailable on
personal repos); letting any agent process hold both a write credential and untrusted
text.

## Items

- R1. CI trust profile ships (TORUS_AUTOMODE_PROFILE=ci) — done
  Plan: flip automode failopen to fail-closed (classify.ts decide + index.ts verdict switch), force sandbox on over explicit TORUS_SANDBOX=off, decide degrade-fatality, promote the ci-bot skill prose to executable preset; docs-coverage + env-hygiene tests in same PR.
  Evidence: plan 2026-11-12-ci-trust-profile (9/9 tasks); main commits 60f2e70..ee27ffc (parser, CI_BASELINE_DENY floor, fail-closed verdict + bypass-inert wiring, forced-full sandbox + fatal degrade, ci gates on interactive_bash/monitor/bg, docs, dispatch-only runner smoke); 221+ suite tests green; ./make.sh check green; lens-review converged (3 rounds + 2 targeted fix verifications); real-surface legs green (sandbox-forced-over-off, fail-closed judge block); gap: GH-runner dispatch needs a model-credential secret wired into the smoke step (user action).
- R2. Untrusted-input fencing for review runs — done
  Plan: fence PR title/body/diff as data at ingest (boundary markers, size caps, invisible-unicode/control stripping), reader-agent pattern for anything needing summarization; hardens comment-checker or adds a sanitize step before prompts.
  Evidence: plan 2026-11-20-untrusted-fencing (7/7); main commits d5a9726..46023f8 (extensions/untrusted.ts fence module, serve webhook payload fencing, runtime/bin/fence.mjs CLI, docs); 55 suite tests green; ./make.sh check green; lens-review converged (3 rounds: coverage REJECT on the composition-order claim → fixed → two clean rounds; 11 escape vectors probed, zero survivors); real-surface serve webhook + CLI artifacts captured; scope settled: /run, ACP, pi-web-access tool_results intentionally unfenced (web-access = future item).
- R3. Reviewer v1: comment-only PR review workflow — done
  Depends: R1, R2
  Plan: pull_request-triggered workflow, contents:read + pull-requests:write, model key only (no write token), /skill:lens-review forced via prompt, findings posted as COMMENT reviews (arg-array gh api, dedup marker, run-once reservation, per-PR concurrency, first-time-contributor skip); verdict file + nonzero exit on Blocker.
  Evidence: plan 2026-11-21-pr-reviewer-v1 (4/4); main commits 1f090e3 + 319f675 (base-checkout architecture after F1 falsified the head-checkout design: conductor/engine/guard stack run trusted base code, diff via gh pr diff fenced as data, token scoping, npm ci --ignore-scripts); lens-review converged in 2 rounds (r1 REJECT caught the PR-head-code flaw + the token gap; r2 all four lenses clean); F2 real-surface QA: fence round-trip with injection-inert output, local conductor end-to-end (honest VERDICT: REJECT on a trivial fixture), VERDICT-line convention live; posting + wired-credential legs = first real PR (documented in the workflow header).
- R4. Machine-verdict contract closes the loop — done
  Plan: plan-lint.mjs (roadmap-lint analog, exit codes), lens-review bound-verdict-or-refuse rule, DelegationOutcome structured verdict file convention; driver-gateable signals for every loop stage.
  Evidence: plan 2026-11-21-machine-verdict-contract (8/8); main commits 0a33c63..9850ab2 (plangrammar lint core + plan-lint CLI, work_start REFUSED — plan lint bind gate, beacon exitCode/error/noProgress fold-ins, serve wait:true verdict six keys, typed lens verified rows, docs/machine-contracts.md + README row); lens-review converged in 3 rounds (2 coverage REJECTs fixed: silent fixture degradation, missing drift-guard + F-task-rule coverage; security zero findings all rounds); F2 real-surface QA: malformed-plan refusal naming lines, valid bind, serve verdict live, unbound lens VERDICT: OKAY line live.
- R5. Merge plane: token-isolated gated auto-merge — done
  Depends: R3, R4
  Plan: separate job consuming verdict files + required checks + branch protection, gh pr merge --auto (AUTO_APPROVE_PAT or App identity, actor-filtered lanes — renovate first), re-approve after pushes (dismiss_stale), update-branch for strict, protected-files threat scan → REQUEST_CHANGES; never sees PR text.
  Evidence: plan 2026-11-21-merge-plane (4/4); main commits 5aa040a + 6c263bb + d72ba9d (auto-merge.yml: the Bot-authored lane with the github-actions[bot] identity filter in both verdict jq programs after the F1 self-approval Blocker, three live-head-sha re-fetch guards closing the TOCTOU race family, never-merge data filters, verdict= on every lane, summary ladder on proceed); lens-review converged in 3 rounds (r1 security Blocker + coverage Major + the late head-SHA race; r2 security TOCTOU Major; r3 all four OKAY); F2 proved every filter/verdict lane with the workflow's verbatim jq programs against synthetic payloads; named residue: the last inter-guard TOCTOU window rests on the repo's dismiss_stale_reviews config (documented in-file); the live approve+merge leg is R7's first Bot-authored PR (inert-until-R7).
- R6. Unattended driver entry (torus auto) — done
  Depends: R4
  Plan: serve-style launcher subcommand wrapping the spawnMember supervisor pattern; per-run timeout, skills param, GET /runs/:id, structured outcomes; serve.test.mjs harness as the regression template.
  Evidence: plan 2026-11-21-auto-driver (6/6); main commits 5a9a532..0a467ae + ab61e5c (serve skills param + GET /runs/:id; extensions/auto 729-line stage chain PLAN/EXECUTE delegations + GATE/LENS driver-anchored root one-shots, machine-signal gating, per-stage timeout, --cwd REQUIRED; launcher auto interception run-to-completion; docs/auto.md + README row); 24+32 test suites green; F1 lens-review converged in 3 rounds (correctness REJECT → freshness guard + exit-2 fix; minor sweep); F2 = 10 real-model crown-leg runs whose failures drove 5 driver fixes (directive plan task, early artifact failure, one state root, unattended gate contract, gate/lens anchor, bind-first execute, resolution-kill) — machinery proven per stage; named residue: gate verdict variance on unchanged plans (LLM-gate property, deterministic first-fresh-wins contract) + audit-coherence micro-race (SIGKILL backstop).
- R7. Issue-to-PR loop runs unattended — done
  Depends: R5, R6
  Plan: label/assign trigger (write-actors only) → roadmap next → plan → GATE PASS gate → execute in worktree → lens → PR authored by separate App identity → merge plane; human environment gate as checkpoint on release-adjacent outcomes.
  Evidence: plan 2026-11-21-issue-pr-loop (4/4); main commits fa032d4 + 06e7086 + e24e2c9 (the auto driver's optional PR stage — post-lens only, branch/commit/push/gh pr create with the title resolution chain, the URL in AutoReport.pr; the CLI --pr/--pr-title flags; the end-to-end recipe in docs/serve.md + the identity contract in docs/auto.md; the consolidated crash-resume persistence at plan-stage completion, process-wide serialization, the state-file preservation); the auto suite 28/0 + serve 45/0; F1 lens-review converged in 3 rounds over the combined R7/R8 range (r1: 3 REJECTs — the crash-resume, the cross-repo collision, the unexecutable PR loop; r2: 2 REJECTs — the state-file wipe, the CLI parse coverage; r3: all four OKAY); F2's legs green; the identity contract documented (the author = the push credentials' identity; the R5 Bot-lane needs an App — operator setup).
- R9. Runner smoke proven on a real GH-hosted runner — planned
  Note: R1's empirical leg is open by choice — the dispatch-only smoke (.github/workflows/ci-profile-smoke.yml) needs a model-credential secret wired into the "Prove the ci trust profile" step (user action; yml comment block documents the spot), then one manual dispatch on main. Owner declined the credential-to-secret path on 2026-11-20; revisit before R3 wires reviewer CI onto the profile.
- R8. Persistent host with webhook ingest — done
  Depends: R6
  Plan: torus serve receiving GitHub webhooks, OpenClaw patterns (lane FIFO with steer, per-run session reopen from JSONL, pid+starttime lock reclaim, crash-loses-one-turn), state continuity (cache or repo-committed plan/verdict artifacts); optional ubuntu-24.04-firewall second egress layer.
  Evidence: plan 2026-11-21-persistent-host (6/6, F1 gap-closed on provider exhaustion); main commits 604ed53 + 9ab28c4 + 74a5f45 (the github trigger class — HMAC verification over the raw body before parse, event/action/repo routing with 404 named zero-spawn, the fenced fireRun path with cwd from operator config; the driver-class auto invocation — in-process startAuto, per-repo serialization 409, crash-resume via the persisted plan artifact; five doc surfaces); serve suite 41/0 + the real-surface script (signed fire → 200 running to done; tampered/missing → 401; wrong repo → 404 named); F1's lens pass parked on provider exhaustion (resets 2026-11-22 22:52) — the compliance-relevant behaviors verified lead-side.

## Now / Next / Later

- Now: none
- Next: R9
- Later: none

## Decision log

- D1 (2026-11-12): Adopt the two-plane architecture (gh-aw model): review plane holds no write credential and emits comments/verdicts only; the merge plane is token-isolated, consumes machine verdicts, never ingests PR text.
- D2 (2026-11-12): Bot approvals never count as human review; approvals via AUTO_APPROVE_PAT (owner PAT) for scoped lanes only, mirroring the renovate pattern; agent-authored PRs use a separate author identity.
- D3 (2026-11-12): Output-side gating is mandatory (GitLost lesson): input trust filtering alone is insufficient; reads of untrusted content de-authorize merge writes for that run.
- D4 (2026-11-12): Engine-pin PRs, release-please flow, and 1.0.0 remain human-only lanes; merge queues are out (personal repo).
- D5 (2026-11-20): R2 scope = serve webhook path + fence CLI only (owner option A); /run body.task stays verbatim (bearer-gated operator input), ACP out, pi-web-access tool_result fencing deferred to its own future item — the ci profile's sandbox covers the CI case meanwhile; fence never throws (truncate + explicit marker), labels are trusted frame text.
