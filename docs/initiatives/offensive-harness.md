# Initiative — Offensive-security agent harness profile

Created: 2026-10-30
Status: active

## Destination and scope

Destination: torus becomes a world-class offensive-security agent harness as a profile on the existing core — kill-chain agent roster, methodology skills, first-party and curated MCP tooling, a security-tooled container image, deterministic verification, injection-hardened tool output, and a novel-discovery stage — with every claim measured on public benchmarks.

Scope: full-spectrum offensive focus (web, network/AD, cloud, CTF, bug bounty) delivered through existing extension points (agents/*.md, skills, .pi/mcp.json, automode profiles, serve triggers, container image) plus exactly two new extensions (tmux interactive-tool surface; tool-output injection filter). Source of truth: research journal `research/2026-10-30-offensive-agent-harness/` (REPORT.md, 143-source ledger).

Non-goals: no fork or dedicated distribution (profile on core); no heavy gating or scope-wall safety architecture — operator-responsibility posture, audit and guardrails adopted as reliability engineering only; no PDDL/HTN chain planner (graph+receipts+intent layer chosen); no LLM custom fuzzer mutator or snapshot fuzzing runtime in the committed path (optional/moonshot, revisit by decision); all initiative work lands on a dedicated local integration branch and is never pushed to the remote until the owner explicitly directs it (local commits only); no core refactors unrelated to the profile; landed artifacts (commits, code, docs) carry no upstream-project name references — provenance and benchmark citations stay in plans, ledgers, and the research journal.

## Items

- R1. Offensive agent roster, engagement schema, and pentest trust profile — done
  Evidence: 10 commits e7b5699..e4554c0 on feat/offensive-harness (local-only per D9); five contract-tested agents live; engagement skill + schema assets + ajv-free contract test; pentest profile; full suite 1174/0 + lint 0 at every gate; live lab chain produced one verified high-severity finding with independently re-executed replay; plan 2026-10-30-r1-offensive-roster completed 14/14 with 33 ledger rows
  Decision: D1, D2, D3, D5
  Note: verified zero-TS path — tools globs like mcp__nmap__* need no KNOWN_TOOLS edit; child spawn and .pi/mcp.json stdio semantics confirmed against engine source in the research journal
- R2. Dynamic MCP attach extension + CLI/REST toolbox skill (host-native) — planned
  Plan: offensive-profile extension probing local availability at session start and registering the lean MCP tier asynchronously (playwright always local; metasploit when a local install or host container runtime is detected, dangerous-actions gate off by default; bloodhound by URL when a CE instance is reachable); first survey question is whether the extension registerMcpServer API supports stdio command/args or is URL-only (source-check the pinned engine); toolbox skill ships the structured-CLI/REST recipes (ProjectDiscovery pipes, nmap XML, internetdb and interactsh as curl recipes, ffuf/certipy/coercer JSON flags, evidence-dir conventions); agent frontmatter gains the server globs taught in body; containerized deployments explicitly out of scope here
  Depends: R1
  Note: wave-4 archetype rule governs the tier split: MCP only for stateful-session or credential-holding surfaces, everything else rides bash/fetch via the toolbox skill; sliver and lsassy deferred to the C2/thin-wrapper era
- R3. Security-tooled container image variant — planned
  Note: from R1 execution: this machine runs containers via podman (docker CLI emulated); pull and run worked for the lab target, verify the image-test target under podman when R3 starts
  Plan: clone the Dockerfile extending only the runtime apt layer (nmap, nuclei, sqlmap, dnsutils, impacket, lsassy) with ARG-pinned fetches and NET_RAW documentation; verified via the image-test target; container is the honest isolation boundary (sandbox never confines raw sockets)
  Depends: R1
- R4. tmux interactive-tool extension — planned
  Plan: first new-code deliverable — tmux_session tool with prompt-pattern detection, non-blocking parallel sessions, capture snapshots, children-capable, output routed through guards; reference design is the prompt-detection and non-blocking-REPL patterns validated in the journal
  Depends: R1
- R5. Injection-filter extension and verifier protocol — planned
  Plan: second new-code deliverable — tool_result hook doing decode-before-trust (base32/64/hex/ROT13 decode then exec-shape pattern check), datamarking, decode-and-execute write blocks, with the published 140-attempt attack set as the regression suite (<50ms target); plus the no-claim-without-replay verifier protocol
  Depends: R2
- R6. Budget stopping and health auto-pause — planned
  Plan: delegation budgets plus resource-stopping thresholds (~40 tool calls / cost-equivalent / stall timer per subtask) and monitor-based target-health auto-pause
  Depends: R1
- R7. Benchmark harness and report generation — planned
  Plan: public benchmark runner (104-challenge validation set plus CTF slices) with bare-agent A/B isolation, and the report pipeline (SARIF + Markdown + report-platform API) in the four-part buyer-grade format; acceptance is a reproducible published table plus a report artifact
  Depends: R2, R4
  Note: from R1 execution: branch-only rosters are exercised via one-shot JSON-mode sessions with cwd in the branch worktree; benchmark runs should reuse that mechanic; pwn.college REST + CTFd API are the benchmark substrate candidates (agent-first challenge repos)
- R8. Differentiators: model-alloy fanout, blackboard teams, remediation loop, continuous mode — planned
  Plan: cross-provider alloy solver threads, heterogeneous child-team composition with asymmetric roles and budget-aware suppression, exploit-as-fix-test reopen state machine, serve-triggered continuous engagements
  Depends: R7
- R9. Novel-discovery stage: hypothesizer, variant seeder, chain-state layer — planned
  Plan: hypothesizer agent with one-hypothesis-per-restart sampling, variant-analysis seeding (diffs, prior-CVE analogy, code-model packs), open-ended hunting as explicit opt-in experimental mode, and the external attack graph with credential-reactivation, per-hop proof receipts, and explicit attack intents; BloodHound Cypher as the AD substrate
  Depends: R5, R7
- R10. Fuzzing workstream — planned
  Plan: campaign-as-monitor (stats/StatsD perception, artifact events), plateau-triggered LLM seeding, spec/grammar synthesizer subagent, crash-triage subagent; optional custom mutator and snapshot runtime only by future decision
  Depends: R3, R2
- R11. Blind-spot niches in priority order — planned
  Plan: authorization/business-logic hypothesis testing with two-account differential oracles first, then client-side JS/DOM comprehension, then parser-differential spec-vs-implementation diffing; each niche pairs LLM-comprehension hypotheses with deterministic validators
  Depends: R9
  Note: playwright-mcp (R2) is the named tool for the DOM/authz niches; interactsh is the blind-vuln oracle
- R12. Thin-wrapper tier: impacket, vol3, lsassy, Pacu, frida — planned
  Plan: in-house wrappers over native library APIs where a persistent session model helps (impacket exec classes, Volatility 3 plugin API, lsassy typed credentials, Pacu session store, frida REPL); gated on lab targets (Windows lab for lsassy/vol3); ships as skill bin or profile extension per surface
  Depends: R9
- R13. REST-driver tier: bettercap, kismet, MobSF, theHarvester, FACT — planned
  Plan: fetch-tier drivers plus self-hosted server startup recipes for the REST-native tooling (wireless, mobile, firmware slices); no MCP wrappers where a stateless GET suffices
  Depends: R2
- R14. Isolation and credential layer — planned
  Plan: containerized MCP runtime via the docker mcp-gateway with per-tool policies, ssh-mcp disposable-Kali backbone, Vault TTL leases and the no-secret-egress pattern for engagement credentials
  Depends: R3

## Now / Next / Later

- Now: R2
- Next: R4, R5
- Later: R3, R6, R7, R8, R9, R10, R11, R12, R13, R14

## Decision log

- D1 (2026-10-30): Adopted this roadmap from the 2026-10-30 market-analysis research run (19 delegations, 3 waves): torus becomes an offensive-security harness as a profile on the existing core, delivered in plan-sized slices R1-R11
- D2 (2026-10-30): Profile on core, not a fork or dedicated distro — offensive focus ships via agents, skills, MCP config, container variant, and two new extensions (user interview round 1)
- D3 (2026-10-30): Operator-responsibility safety posture with log-only oversight; commercial safety architectures adopted selectively as reliability features (validators, auto-pause, immutable traces), never as gating (round 1)
- D4 (2026-10-30): Verified autonomy with phase gates as the default engagement posture — deterministic validators, solver caps, fresh restarts; human gates at phase boundaries and destructive actions (round 2)
- D5 (2026-10-30): Hybrid API-first tool integration — first-party native-RPC MCP wrappers for A-grade surfaces, curated REST-native third parties for recon/OSINT, structured-output CLI for the rest (round 2)
- D6 (2026-10-30): Spotlight+filter injection hardening — tool-output delimiting, decode-before-trust deterministic filter, scoped credentials; no dual-LLM quarantine layer (round 2)
- D7 (2026-10-30): Novel discovery ships both modes — seeded variant engine default, open-ended hunting opt-in experimental; blind-spot niche order authz → DOM → parsers; chain substrate is graph+receipts+intent, planner deferred (round 3)
- D8 (2026-10-30): Fuzzing depth monitor+seed+triage (lead's call on unanswered round-3 item); custom mutator optional in R8, snapshot runtime moonshot outside committed path
- D9 (2026-10-30): Initiative-wide containment: execution lands on a separate integration branch (not main, not remote); pushing to GitHub happens only on the owner's explicit later instruction; applies to every item R1-R11
- D10 (2026-10-30): R1 completed and synced: no falsified roadmap assumptions found in the execution ledger; two operational notes recorded (podman-emulated docker for R3; JSON-mode worktree sessions for R7)
- D11 (2026-10-31): Integration archetype rule from the wave-4 tooling sweep: MCP only for stateful-session or credential-holding surfaces; structured-CLI and REST-native tooling rides bash/fetch via a toolbox skill; attach is dynamic (extension probes local availability at session start, registers asynchronously) rather than static per-project config; host-native first iteration, container image descoped behind tmux and the injection filter
- D12 (2026-10-31): Roadmap absorbs the wave-4 sweep: R2 rewritten to the lean tier + toolbox skill, R12 (thin wrappers), R13 (REST drivers), R14 (isolation/credentials) added, R7/R9/R10/R11 armed with named tools
