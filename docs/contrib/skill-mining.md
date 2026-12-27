# Skill mining

How to bake an ecosystem skill into a torus built-in: sweep the skill registry, install candidates into a throwaway directory, distill them with delegated explorers, synthesize one `SKILL.md`, and run the spec gates. The workflow produced `skills/site-design`; the same shape applies to any skill the repo should own. The input is other people's guidance; the output follows this repository's contracts, so the mining steps differ from a plain install.

## Sweep the registry

Search the registry from several query angles, because a single query misses the skills named after a different vocabulary for the same problem:

```sh
npx skills find "site design"
npx skills find "landing page"
npx skills find "design review"
```

Treat the listed install counts as stale, and expect some listed skills and their repos to be dead. The sweep produces a candidate list; it does not rank one.

## Install candidates into a throwaway directory

Never install mined candidates into the repository or your home skills directory. Use a scratch directory:

```sh
mkdir -p /tmp/skill-mine && cd /tmp/skill-mine
npx -y skills add owner/repo@skill -y
```

Each candidate lands under `./.agents/skills/`, which keeps the mined files separate from `skills/` and makes the whole harvest disposable. A failed install is data, not a blocker: dead repos drop out of the candidate list.

## Distill with explorers

Fan out one explorer child per candidate skill over the mined files. Brief each one for durable content, roughly:

- the principles that survive outside the original project's stack and tooling
- the anti-patterns the skill warns against, with the reasons
- the process steps in the order they run
- verbatim rules worth carrying over word for word

Send the briefs at around ninety lines so the children read the files instead of summarizing a summary. Ask for evidence from the mined text, not the child's own invention.

## Synthesize into a built-in

Write `skills/<name>/SKILL.md` from the distillations, keeping the repository's contracts:

- the H1 equals the skill's directory name
- no em dashes and no filler words
- the frontmatter `description` is quoted and names when to use the skill
- guidance carries the reasoning, so a future maintainer can re-derive it

Drop what belongs to the source project's toolchain; the repo that owns the site or the workflow keeps those rules. Where candidates disagree, resolve the disagreement yourself and record the winning reason in the skill's prose.

## Verify

Run the gates in this order, then the full suite:

```sh
npx markdownlint-cli2 skills/<name>/SKILL.md
node --experimental-strip-types --import ./tests/resolve-ts-hook.mjs --test tests/skills-spec.test.mjs tests/docs-style.test.mjs
npm test
```

`tests/skills-spec.test.mjs` checks the frontmatter and H1 contracts; `tests/docs-style.test.mjs` enforces the prose rubric in [docs/contrib/style.md](style.md). Fix what they report, then run the full suite before opening the PR.
