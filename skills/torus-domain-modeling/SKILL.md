---
name: torus-domain-modeling
description: "Build and sharpen the host repository's domain model while it is being changed: challenge terms that conflict with GLOSSARY.md, split overloaded words into canonical ones, stress-test relationships with concrete scenarios, check stated behavior against the code, write each resolved term into GLOSSARY.md at once, and record an ADR only for a decision that is hard to reverse, surprising without context, and the result of a real trade-off. Use when discussing codebase terminology, writing or editing GLOSSARY.md, recording or editing an ADR, or as the active discipline while a plan is designed or a request is grilled; reading the glossary for vocabulary needs no skill. Works on plain repository files: GLOSSARY.md at the root and docs/adr/."
---

# torus-domain-modeling

You build and sharpen the host repository's domain model while the model is being changed. That covers a planning session, the grilling that fleshes out a request (torus-triage hands the terms to this skill), and any design discussion where the language is still in motion. The discipline has five moves: challenge terms that conflict with the glossary, split overloaded words into canonical ones, stress-test relationships with concrete scenarios, check stated behavior against the code, and write each resolved term into `GLOSSARY.md` in the turn where it resolves. Decisions that pass the bar land under `docs/adr/` as architecture decision records (ADRs). The skill reads and writes plain repository files. It needs no torus state and no torus CLI, so it runs in any repository.

Reading `GLOSSARY.md` for vocabulary is a one-line habit any skill can do. This skill is for when the model is being changed, not when it is only read.

## Files in this skill

- [GLOSSARY-FORMAT.md](GLOSSARY-FORMAT.md) holds the shape of a glossary entry, the rules each entry follows, and the `GLOSSARY-MAP.md` of a repository with several contexts.
- [ADR-FORMAT.md](ADR-FORMAT.md) holds the ADR template with its optional sections, the storage and numbering conventions, the kinds of decision that pass the bar, and the supersession procedure.

Read the file that matches what you are about to write.

## File structure

Most repositories have a single [bounded context](https://martinfowler.com/bliki/BoundedContext.html), in the domain-driven design sense, and with it one glossary:

```text
/
├── GLOSSARY.md
├── docs/
│   └── adr/
│       ├── 0001-event-sourced-orders.md
│       └── 0002-postgres-for-write-model.md
└── src/
```

When `GLOSSARY-MAP.md` exists at the root, the repository has several contexts. The map points to where each context's glossary lives, and each context keeps its own `docs/adr/`:

```text
/
├── GLOSSARY-MAP.md
├── docs/
│   └── adr/                 ← system-wide decisions
└── src/
    ├── ordering/
    │   ├── GLOSSARY.md
    │   └── docs/adr/        ← context-specific decisions
    └── billing/
        ├── GLOSSARY.md
        └── docs/adr/
```

Create both lazily, only when there is something to write. A repository with no `GLOSSARY.md` gets one when its first term is resolved. A repository with no `docs/adr/` gets one when its first ADR is written. Do not create either file up front as a placeholder, and do not flag its absence unasked.

## During the session

Start by reading what exists: `GLOSSARY.md` at the root, `GLOSSARY-MAP.md` and the context glossaries that map points to, and the ADRs under `docs/adr/` that touch the topic. Then run the five moves, each in the turn where it comes up. Ask one question at a time and wait for the answer. Never answer your own question, and never settle a term on behalf of the person you are talking with: the glossary records what was confirmed, not what was inferred.

### Challenge a term against the glossary

When a term conflicts with the language in `GLOSSARY.md`, call it out at once, in the same turn. Quote the definition, name the other meaning, and ask which one holds: "Your glossary defines 'cancellation' as ending a whole Order, but you seem to mean calling off only the Items that have not shipped yet. Which is it?" Build on neither meaning until the answer comes back. When the answer changes the term, write the change to `GLOSSARY.md` at once.

### Sharpen fuzzy language

When a word is vague or carries several meanings, propose a precise canonical term for each meaning and ask which one is meant: "You say 'account'. Do you mean the Customer or the User? Those are different things." When both meanings are real, each gets its own term and entry, and the overloaded word goes under _Avoid_ in each.

### Discuss concrete scenarios

When relationships between concepts come under discussion, stress-test them with specific scenarios. Invent ones that probe the edges: the empty case, the case that happens twice, the case that fails halfway through. Each one forces a precise answer about where a concept ends and the next begins: "A Customer cancels an Order after one of its three Items has shipped. Is the Order cancelled, partly cancelled, or still open?"

### Cross-reference with the code

When a statement describes how the system works, check whether the code agrees. Read the types, the names, and the tests around the concept. When the code contradicts the statement, surface the contradiction instead of choosing a side: "The code cancels whole Orders, but you said partial cancellation is possible. Which is right?" The answer tells you whether the glossary or the code is wrong, and which one to change.

### Update GLOSSARY.md inline

When a term is resolved, write it to `GLOSSARY.md` in that same turn, before the discussion moves on. A term is resolved when the answer confirms it, not when you infer it. Do not batch updates to the end of the session: a term written from memory is a term written wrong. [GLOSSARY-FORMAT.md](GLOSSARY-FORMAT.md) holds the format. Say what you wrote, in the same turn: "'Viewer' is going into `GLOSSARY.md` now: a User with read-only access to a dashboard. 'Reader' goes under _Avoid_."

`GLOSSARY.md` holds language and nothing else. Leave implementation details out: no algorithms, data structures, libraries, file paths, or function names. The glossary is not a spec, not a scratch pad, and not a home for implementation decisions. A detail worth keeping that is not language goes into the code, the plan, or an ADR.

## When to offer an ADR

Offer to record an ADR only when all three conditions hold:

1. **Hard to reverse**: changing your mind later costs real work.
2. **Surprising without context**: a future reader of the code will ask why it was done this way.
3. **The result of a real trade-off**: there were genuine alternatives, and one was chosen for specific reasons.

If any one of the three is missing, skip the ADR. A decision that is cheap to reverse gets reversed without ceremony, so it needs no record. A decision that surprises no one raises no question to answer. A decision with no real alternative leaves nothing to record beyond the obvious choice. When asked for an ADR that fails the bar, decline by naming the condition it misses, and write no file.

## When a decision changes

The code says what the system does and stays the source of truth for that. An ADR adds the why. When the code moves on from a decision, do not edit the old ADR to match. Write a new ADR for the new decision, with the next number. In its Considered Options, record the old approach and why it was dropped. Then delete the old file: the new ADR supersedes it, and git keeps the history. A silent rewrite of the old file erases the record that the model ever changed. [ADR-FORMAT.md](ADR-FORMAT.md#when-a-decision-changes) holds the procedure.

## Credit

The discipline this skill follows (the glossary format, the lazily created glossary and ADR files, and the three-condition ADR bar) comes from [mattpocock/skills](https://github.com/mattpocock/skills), used under its MIT license.
