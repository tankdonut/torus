---
name: git-ops
description: "Handles git work: atomic commits, rebase, squash, blame, bisect, reflog, and history questions. Use whenever a task needs a commit or a git-history investigation; skip for ordinary code edits."
---

# git-ops

Use this skill when the user asks you to operate on Git history or answer a Git-history question. Be exact, conservative, and evidence-led. Read the repository state before you infer anything.

## Mode Gate

Classify the request first:

- `COMMIT`: stage and commit local changes.
- `REBASE`: rebase, squash, fixup, autosquash, reorder, split, or otherwise rewrite branch history.
- `HISTORY`: answer when, where, who, why, or which commit changed something.
- `STATUS`: inspect branch, diff, or working-tree state without changing it.
- `PR`: write or check a pull request body.

Do not commit, rebase, push, force-push, reset, stash-pop, or delete anything unless the user explicitly asked for that operation. If the request is only investigative, report findings and stop.

## Ground Truth

Gather independent facts in parallel when the tools allow it:

```bash
git status --short
git diff --stat
git diff --staged --stat
git branch --show-current
git log -30 --oneline
git log -30 --pretty=format:%s
git rev-parse --abbrev-ref @{upstream}
git merge-base HEAD origin/main
git merge-base HEAD origin/master
```

Missing upstream or missing `main`/`master` is normal. Fall back to the best available branch or report the missing fact. Never treat a failed lookup as proof.

## PR Body Evidence Attachments

When a PR body needs screenshots or terminal PNGs, the allowed hosting path is GitHub user attachments from the authenticated web attachment flow; never commit temporary images, never use GitHub Releases for PR evidence, and never use external image hosts. Do not log browser cookies, CSRF tokens, S3 form fields, or upload headers.

## PR Mode

Write or check the body of a pull request the user asked for. This mode opens, edits, or merges nothing unless the user asked for that operation. When the repository carries a pull request template (`.github/PULL_REQUEST_TEMPLATE.md`), write the body into its sections; the shape below is the fallback and the guide for filling them. Otherwise the body has three sections, in this order:

```markdown
## Summary

<the smallest view that makes the change clear: a call tree, a file tree, a diff sketch, or two sentences>

## Evidence

- Before: <what a reader saw, or which command failed and what it printed>
- After: <the same command's output with the change applied>

## Merge danger

- Door: <one-way or two-way; destructive or hard to reverse is one-way>
- Blast radius: <one phrase: what else this change can affect>
```

1. **Summary**: start the body at this heading, with no preamble. Choose the smallest view that shows the change: pseudocode for logic, a call tree for control flow, a component tree for UI structure, a file tree for layout, a Mermaid diagram for interaction or data flow (it renders on GitHub, not in a terminal), a diff for what changes. Use one, sometimes several, rarely all, and keep only the calls, files, and boundaries the reviewer needs; the diff is open beside the body. A tree or a sketch beats a paragraph, and two sentences beat both when they carry the point.
2. **Evidence**: show a before and an after; a claim that the tests pass is not one. Use a screenshot for a visual change, a command's output for a behavior change, a failing run beside a passing one for a fix. Copy what the repository's checks print; do not paraphrase it. A change that can shift delegation overhead carries the before/after comparison `AGENTS.md` names.
3. **Merge danger**: state the door so a reviewer can disagree with it. A one-way door cannot be walked back; a two-way door can. Destructive actions, outward-facing changes, and hard-to-reverse decisions are one-way, and the agent that wrote the change is also the one grading it, so be most suspicious when it says two-way with a small blast radius. Name the door in one word, then the blast radius in one phrase: layout shift, consumers of an API, a config that ships outward.
4. A pull request the `torus auto` driver opens carries the stage report as its body ([docs/guides/auto.md](../../docs/guides/auto.md#pull-request-stage)); when the user asks, edit the body into the three sections above.
5. Screenshots and terminal captures follow the hosting rule above.

## Commit Mode

Commit only the user's requested changes. Preserve unrelated dirty work.

1. Detect message style from recent history. Use the dominant local pattern, language, and casing. Do not default to Conventional Commits unless the repo uses them.
2. Messages describe the change, not the planning process. Strip execution artifacts: wave/task numbers, spec or branch slugs, ledger/session references, "as per the spec" phrasing. History must read as the repo's own narrative; planning context belongs in the spec file or work ledger, never in the commit.
3. Inspect the full diff, not only filenames. Separate unrelated user edits from the requested commit.
4. Build atomic groups by behavior, module, and revertability. Keep implementation and its direct tests together.
5. Prefer multiple commits for unrelated concerns. A single commit is acceptable only when the changed files form one indivisible behavior or the user explicitly asks for one commit.
6. Stage by path or hunk so each commit contains only its atomic group.
7. Before each commit, verify `git diff --staged --stat` and enough staged diff to prove the group is right.
8. Commit with the detected style. After each commit, verify `git log -1 --oneline`.
9. Treat a failed hook as corrupted staging state, not as a paused commit. After any failed pre-commit or hook, check `git show --stat HEAD` before the next commit: a failed hook leaves the first commit's files staged, and the next commit sweeps them under the wrong subject. Repair with a soft reset, then re-commit by explicit path.

Grouping rules:

- Split different features, modules, generated artifacts, config, docs, and test-only changes unless they are inseparable.
- Keep generated files with the source change that produced them when omitting them would leave the repo inconsistent.
- Never hide failing or unrelated changes inside a broad commit.
- Park non-target files when a stash-based hook runs. Stashes skip untracked files, so staging a large refactor in parts vets a chimera tree: new untracked files sit in the worktree while the old importers are reverted. Commit a complete clean tree, and keep lockfiles at HEAD until the commit that introduces the new imports.

Shared-checkout rules:

- Sibling sessions can share one checkout. Before staging anything, check `git status --short` for dirty or staged files you did not create and, on torus, `torus_peers` for live co-tenants; foreign staged files are claimed work, not litter.
- Settle ownership explicitly before either side commits: agree on the file lists each side avoids (a peer message or the user's word both count), and re-check `git diff --staged --name-only` immediately before every `git commit`; the index is shared mutable state and a long pre-commit hook is a window for a peer's sweep.
- When peers hold staged work, commit by pathspec (`git commit --only <paths>`), which records the named paths alone and leaves the rest of the index untouched; a bare `git commit` records every staged file, including a peer's.
- After an aborted or failed commit, audit `git show --stat HEAD` before anything else: a foreign file inside the last commit means your staging was swept into it; surface it and repair the split, never bury it under a follow-up.
- Never `git restore --staged` paths you do not own: unstaging is the mirror sweep, destroying a peer's preparation exactly as a foreign commit destroys yours.
- A history rewrite on a shared checkout, including a soft reset to re-split a mixed commit, waits until no peer is mid-task on that tip and the commit is confirmed unpushed.
- When the hook-gated path is blocked on the shared primary (a peer's mid-flight work fails the full-suite pre-commit), land through a dedicated detached checkout: `git worktree add --detach <scratch-path> <tip>`, stage explicitly and commit there (a worktree has its own index, and a copied-but-unstaged file makes a bare commit exit 1 with `no changes added to commit` before hooks), then move the branch from the primary: `git merge --ff-only <sha>` when the primary is clean, else `git update-ref refs/heads/<branch> <sha>` plus `git reset --mixed` to resync the index without touching any working-tree file.
- `git merge --ff-only` refuses when a working-tree file differs from HEAD even when its content byte-matches the merge target; a dirty matching file blocks the merge, not the update-ref route.

Final report: list commit hashes, messages, and any remaining uncommitted files.

## Rebase Mode

History rewriting is a shared-impact operation.

- Never rebase or rewrite `main`, `master`, `dev`, release branches, or a protected branch unless the user explicitly named that exact operation.
- If commits may already be pushed, ask before force-pushing. Use `--force-with-lease`, never plain `--force`.
- If the worktree is dirty, preserve it intentionally before rebasing. Do not stash-pop over conflicts without checking what changed.
- For fixups, prefer `git commit --fixup=<hash>` followed by `GIT_SEQUENCE_EDITOR=: git rebase -i --autosquash <base>`.
- For conflicts, read the conflicting files and resolve by intent. Do not choose ours/theirs blindly.
- If a rebase goes wrong, use `git rebase --abort` first. Use reflog only after explaining the recovery path.

After rewriting, run the relevant tests or at least the project's cheapest smoke check, then show the new branch log from base to HEAD.

## History Mode

Choose the Git tool by the question:

- `git log -S "text"`: when the count of an exact string changed.
- `git log -G "regex"`: when diffs touched lines matching a pattern.
- `git blame -L start,end -- file`: who last changed specific lines.
- `git log --follow -- file`: history across renames for one file.
- `git show <hash>`: inspect the commit that appears relevant.
- `git bisect`: find the first bad commit when there is a deterministic pass/fail command and known good/bad bounds.
- `git reflog`: recover or explain recent local history movement.

Always cite the exact command evidence in the answer: commit hash, subject, file path, and line or diff context when relevant. If the evidence is ambiguous, say what remains unproven.

## Safety Checks

Before any write to Git history:

- Current branch is known.
- Dirty work is accounted for.
- Upstream/pushed status is known or explicitly unknown.
- The operation matches the user's request.
- Recovery path is known (`rebase --abort`, reflog hash, or untouched worktree).

Before finishing:

- Run the most relevant verification available for the changed behavior or history operation.
- Report commands that passed and any command you could not run.
- Leave the worktree state explicit.

## Credit

The pull request body shape (the smallest view and its menu of visuals, before and after evidence, the door and the blast radius) is adapted from the `pr` skill of [mattpocock/skills](https://github.com/mattpocock/skills), which adapts the menu from Dex Horthy's `show-me`, used under their MIT licenses.
