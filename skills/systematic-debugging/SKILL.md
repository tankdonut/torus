---
name: systematic-debugging
license: MIT
description: "Use when encountering any bug, test failure, build failure, or unexpected behavior, before proposing fixes. Root cause first: investigate, compare patterns, test one hypothesis at a time, then fix with a failing test. Symptom patches without root cause are failure."
---

# systematic-debugging

**Core principle:** ALWAYS find root cause before attempting fixes. Symptom fixes are failure.

**Violating the letter of this process is violating the spirit of debugging.**

## The Iron Law

```text
NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST
```

If you haven't completed Phase 1, you cannot propose fixes.

## When to Use

Use for ANY technical issue: test failures, production bugs, unexpected behavior, performance problems, build failures, integration issues.

**Use this ESPECIALLY when:**

- Under time pressure (emergencies make guessing tempting)
- "Just one quick fix" seems obvious
- You've already tried multiple fixes
- Previous fix didn't work
- You don't fully understand the issue

**Don't skip when:**

- Issue seems `simple` (`simple` bugs have root causes too)
- You're in a hurry (rushing guarantees rework)
- The user wants it fixed NOW (systematic is faster than thrashing)

## The Four Phases

You MUST complete each phase before proceeding to the next, and run the Cleanup checklist before declaring done.

### Phase 1: Root Cause Investigation

**BEFORE attempting ANY fix:**

1. **Read Error Messages Carefully**
   - Don't skip past errors or warnings: they often contain the exact solution
   - Read stack traces completely; note line numbers, file paths, error codes
   - For type errors: `lsp_diagnostics` on the file or directory beats re-reading code

2. **Reproduce Consistently**
   - Can you trigger it reliably? What are the exact steps? Does it happen every time?
   - If not reproducible → gather more data, don't guess. For TUI/interactive behavior, drive a real terminal (tmux) instead of assuming

3. **Check Recent Changes**
   - What changed that could cause this? `git diff`, `git log`, `git log -S"<symbol>"`
   - New dependencies, config changes, environmental differences

4. **Gather Evidence in Multi-Component Systems**

   WHEN the system has multiple components (config resolution → launcher spawn → child process → output capture):

   **BEFORE proposing fixes, add diagnostic instrumentation. Tag every log line with a unique prefix (e.g. `[DEBUG-a4f2]`) so cleanup at the end is a single grep:**

   ```text
   For EACH component boundary:
     - Log what data enters the component
     - Log what data exits the component
     - Verify environment/config propagation
     - Check state at each layer
     - Tag each line with the prefix so the noise greps away cleanly

   Run once to gather evidence showing WHERE it breaks
   THEN analyze evidence to identify the failing component
   THEN investigate that specific component
   ```

   **Example (Node pipeline):**

   ```bash
   # Layer 1: env resolution
   node -e 'console.log("[DEBUG-a4f2] env keys:", Object.keys(process.env).filter(k=>k.startsWith("TORUS")).join(","))'
   # Layer 2: launcher argument passing
   node --experimental-strip-types runtime/bin/torus.mjs --version 2>&1 | sed "s/^/[DEBUG-a4f2] /"
   # Layer 3: spawned child stderr/stdout wiring
   # (add a temporary stderr tee tagged [DEBUG-a4f2] at the spawn boundary, run once, remove)
   ```

   **This reveals:** which layer fails (env ✓, resolution ✓, spawn ✗) instead of which layer you assumed.

   Collect evidence in full: never pipe an evidence-gathering command through `head` or `tail`. Truncation is acceptable when reviewing output, never when collecting evidence, where the full result set is the point. When grepping logs for error literals, filter by level (WARN/ERROR) and inspect timestamps rather than trusting substring match counts: your own command text can end up embedded in a logged line and match itself.

5. **Trace Data Flow**

   WHEN the error is deep in a call stack: walk backward with `lsp_goto_definition` / `lsp_find_references`. Where does the bad value originate? What called this with the bad value? Keep tracing up until you find the source. Fix at source, not at symptom.

6. **Build the Feedback Loop**

   Everything downstream consumes one artifact: a tight pass/fail signal for THIS bug. Spend disproportionate effort here. With a loop that goes red on the bug, bisection, hypothesis testing, and instrumentation all become mechanical; without one, no amount of code reading will save you.

   **Ways to construct one, in roughly this order:**

   - **Failing test** at an attach point that reaches the bug: unit, integration, or e2e
   - **CLI invocation** with a fixture input, diffing the output against a known-good snapshot
   - **Replayed trace**: save a real payload, request, or event log to disk, then replay it through the code path in isolation
   - **Throwaway harness**: a minimal subset of the system (one module, mocked deps) that exercises the bug path with a single call
   - **Bisection harness** for bugs that appeared between two known states (commit, dataset, version): automate "boot at state X, check, repeat" so `git bisect run` can drive it
   - **Differential loop**: run the same input through the old and new version (or two configs) and diff the outputs
   - **Property or fuzz loop** for intermittent wrong output: run many random inputs and hunt the failure mode

   **Tighten the loop** once you have one. Treat it as a product:

   - Can I make it faster? Cache setup, skip unrelated init, narrow the scope
   - Can I make the signal sharper? Assert on the specific symptom, not "didn't crash"
   - Can I make it more deterministic? Pin time, seed randomness, isolate the filesystem

   **Non-deterministic bugs:** the goal is not a clean reproduction but a higher reproduction rate. Loop the trigger many times, add stress, narrow timing windows, inject delays. A bug that flakes half the time is debuggable; one that flakes 1% of the time is not. Keep raising the rate.

   **Phase 1 is complete when you can name ONE command that:**

   - You have already run at least once (keep the invocation and its output)
   - Is red-capable: it drives the actual bug path and asserts the user's exact symptom, so it can go red on this bug and green once fixed. Not "runs without erroring": it must catch THIS bug
   - Is deterministic: same verdict every run (flaky bugs: a pinned, high reproduction rate)
   - Is fast: seconds, not minutes
   - Is agent-runnable: it runs unattended

   **If you catch yourself reading code to build a theory before this command exists, STOP.** Jumping straight to a hypothesis is the exact failure this skill prevents. No red-capable command, no Phase 2.

### Phase 2: Pattern Analysis

**Find the pattern before fixing:**

1. **Find Working Examples**
   - Locate similar working code in the same codebase: what works that's similar to what's broken?
   - `torus_astgrep` finds structurally similar call sites; grep finds the obvious ones

2. **Compare Against References**
   - If implementing a known pattern, read the reference implementation COMPLETELY: every line, no skimming
   - Understand the pattern fully before applying

3. **Identify Differences**
   - What's different between working and broken?
   - List every difference, however small. Don't assume "that can't matter"

4. **Understand Dependencies**
   - What other components does this need? What settings, config, environment?
   - What assumptions does it make?

#### Minimise the Repro

Once the Phase 1 loop runs red, shrink the repro to the smallest scenario that still goes red. Cut inputs, callers, config, data, and steps one at a time, re-running the loop after each cut, and keep only the load-bearing elements.

Why: a minimal repro shrinks the hypothesis space in Phase 3 and seeds the regression test. The test itself is then written at the attach point Phase 4 requires; the throwaway repro is deleted per the Cleanup checklist.

Do not proceed to Phase 3 until the repro is reproduced AND minimised.

### Phase 3: Hypothesis and Testing

**Scientific method:**

1. **Rank 3 to 5 Hypotheses**
   - Before testing anything, generate 3 to 5 ranked hypotheses. A single hypothesis anchors on the first plausible idea
   - State each clearly: "I think X is the root cause because Y"
   - Each must be falsifiable: it states its prediction. "If X is the cause, then changing Y makes the bug disappear, or changing Z makes it worse"
   - A hypothesis without a prediction is discarded or sharpened until it has one
   - Show the ranked list to the user before testing. They often re-rank it instantly ("we changed that config yesterday"). Don't block on it: proceed with your ranking if the user is AFK

2. **Test Minimally**
   - Make the SMALLEST possible change to test the hypothesis
   - One variable at a time. Don't fix multiple things at once

3. **Verify Before Continuing**
   - Did it work? Yes → Phase 4
   - Didn't work? Discard it and test the next ranked hypothesis: DON'T add more fixes on top

4. **When You Don't Know**
   - Say "I don't understand X". Don't pretend to know: research more or ask

### Phase 4: Implementation

**Fix the root cause, not the symptom:**

1. **Create Failing Test Case**
   - Simplest possible reproduction, automated in the repo's test framework (one-off script only if no framework fits)
   - The test lands at a correct attach point: one that exercises the real bug pattern as it occurs at the call site. A too-shallow attach point (a single-caller test when the bug needs multiple callers, a unit test that can't replicate the chain that triggered the bug) produces false confidence
   - A too-shallow attach point is itself a limitation surfaced to the user: note it and tell the user, don't settle for the false confidence
   - MUST exist before fixing: a fix without a failing test is an opinion

2. **Instrument Against Predictions**
   - Each probe maps to a specific hypothesis prediction from Phase 3: instrument the boundary that distinguishes hypothesis #1 from #2, not everything at once
   - Tag every debug log with a unique prefix (e.g. `[DEBUG-a4f2]`) so cleanup at the end is a single grep. Untagged logs survive; tagged logs die. The Phase 1 example carries the same convention
   - Performance regressions: logs are usually the wrong instrument. Establish a baseline measurement first (timing harness, profiler, query plan), then bisect. Measure first, fix second

3. **Implement Single Fix**
   - Address the root cause identified. ONE change at a time
   - No "while I'm here" improvements, no bundled refactoring

4. **Verify Fix**
   - The failing test passes now; no other tests broke; the issue is actually resolved
   - Run the repo's own gate before claiming success: the smallest check that proves the behavior (adjacent test file, typecheck), not only the one test you wrote

5. **If Fix Doesn't Work**
   - STOP. Count: how many fixes have you tried?
   - If < 3: return to Phase 1, re-analyze with the new information
   - **If ≥ 3: STOP and question the architecture (below), don't attempt fix #4**

6. **If 3+ Fixes Failed: Question Architecture**

   Pattern indicating an architectural problem:

   - Each fix reveals new shared state/coupling in a different place
   - Fixes require "massive refactoring" to implement
   - Each fix creates new symptoms elsewhere

   STOP and question fundamentals: Is this pattern fundamentally sound? Are we sticking with it through sheer inertia? Should the architecture change instead of another symptom patch? Discuss with the user before attempting more fixes. This is NOT a failed hypothesis: this is a wrong architecture.

## Cleanup

Run this checklist before declaring the bug fixed:

- The original repro no longer reproduces (re-run the Phase 1 loop)
- The regression test passes, or the missing attach point is documented
- All `[DEBUG-...]` lines are gone (grep the prefix: tagged logs die, untagged logs survive)
- Throwaway harnesses are deleted
- The confirmed hypothesis is stated where the next debugger learns it: the commit or PR message

## Red Flags: STOP and Follow Process

If you catch yourself thinking:

- "Quick fix for now, investigate later"
- "Just try changing X and see if it works"
- "Add multiple changes, run tests"
- "Skip the test, I'll manually verify"
- "It's probably X, let me fix that"
- "I don't fully understand but this might work"
- "Here are the main problems: [lists fixes without investigation]"
- Proposing solutions before tracing data flow
- **"One more fix attempt" (when already tried 2+)**
- **Each fix reveals a new problem in a different place**

**ALL of these mean: STOP. Return to Phase 1.**

## User Signals You're Doing It Wrong

Watch for these redirections:

- "Is that not happening?" means you assumed without verifying
- "Will it show us...?" means you should have added evidence gathering
- "Stop guessing" means you're proposing fixes without understanding
- "We're stuck?" (frustration) means your approach isn't working

**When you see these:** STOP. Return to Phase 1.

## Common Rationalizations

| Excuse | Reality |
| -------- | --------- |
| "Issue is simple, don't need process" | `Simple` issues have root causes too. Process is fast for `simple` bugs. |
| "Emergency, no time for process" | Systematic debugging is FASTER than guess-and-check thrashing. |
| "Just try this first, then investigate" | First fix sets the pattern. Do it right from the start. |
| "I'll write the test after confirming the fix works" | Untested fixes don't stick. The test proves it. |
| "Multiple fixes at once saves time" | Can't isolate what worked. Causes new bugs. |
| "Reference too long, I'll adapt the pattern" | Partial understanding guarantees bugs. Read it completely. |
| "I see the problem, let me fix it" | Seeing symptoms ≠ understanding root cause. |
| "One more fix attempt" (after 2+ failures) | 3+ failures = architectural problem. Question the pattern, don't fix again. |
| "I have a hypothesis, no need for a loop" | A hypothesis without a red-capable loop is a guess. Build the loop first (Phase 1, step 6); then the hypothesis is testable. |

## Four phases at a glance

| Phase | Key Activities | Success Criteria |
| ------- | --------------- | ------------------ |
| **1. Root Cause** | Read errors, reproduce, check changes, gather evidence, build and tighten the loop | Understand WHAT and WHY; a red-capable loop command exists |
| **2. Pattern** | Find working examples, compare, minimise the repro | Identify differences; minimal repro in hand |
| **3. Hypothesis** | Rank falsifiable hypotheses, test minimally | Confirmed or next ranked hypothesis |
| **4. Implementation** | Tag instrumentation, create failing test at an attach point, fix, verify, run the cleanup checklist | Bug resolved, tests pass, cleanup done |

## When Process Reveals "No Root Cause"

If systematic investigation reveals the issue is truly environmental, timing-dependent, or external:

1. You've completed the process: document what you investigated
2. Implement appropriate handling (retry, timeout, error message)
3. Add logging/monitoring for future investigation

**But:** almost all "no root cause" outcomes are incomplete investigation.
