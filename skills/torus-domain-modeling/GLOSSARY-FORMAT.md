# GLOSSARY.md format

A glossary holds the language of one context: the terms the project uses, what each one means, and which words it rejects in their place. This page defines the shape of the file at the repository root, the shape of a context's own file in a repository with several contexts, and the `GLOSSARY-MAP.md` that points at them.

## Structure

The file opens with the context's name and a one- or two-sentence description of what the context is and why it exists. A `## Language` heading follows, and each term gets an entry beneath it:

```markdown
# Ordering

An Order is what a Customer places and what the business fulfills. This context covers an Order from placement until its last Item ships.

## Language

**Order**:
A commitment by a **Customer** to buy one or more Items, tracked from placement until all Items have shipped.
_Avoid_: Purchase, transaction

**Invoice**:
A request for payment for an **Order**, sent to its **Customer** once the Order has shipped.
_Avoid_: Bill, payment request

**Customer**:
A person or organization that places an **Order**.
_Avoid_: Client, buyer, account
```

An entry has three parts: the term in bold followed by a colon, a definition of one or two sentences, and an _Avoid_ line that lists the rejected synonyms. A long glossary may give each term its own heading instead of the bold line; the rest of the entry stays the same.

## Rules

- **Be opinionated.** When several words name one concept, pick one and list the others under _Avoid_.
- **Keep definitions tight.** One or two sentences at most. Define what a term is, not what it does.
- **Bold other glossary terms inside a definition.** When a definition mentions another term, write it as `**Order**`, and let the sentence around it say how the two relate.
- **Keep implementation out.** No algorithms, data structures, libraries, file paths, or function names. The glossary is language: not a spec, not a scratch pad, not a home for implementation decisions. Those belong in the code, the plan, or an ADR.
- **Include only terms specific to this context.** General programming concepts (timeouts, error types, utility patterns) do not belong, however heavily the project uses them. Before adding a term, decide whether it names a concept of this context or a general programming concept. Only the first belongs.
- **Group terms under subheadings** when natural clusters emerge. If all the terms belong to one cohesive area, a flat list is fine.
- **Edit in place.** A glossary describes the language as it is now, so a term that is renamed, split, or dropped gets its entry changed or removed, and git keeps the history. An ADR is different: a changed decision gets a new file, never an edit of the old one ([ADR-FORMAT.md](ADR-FORMAT.md)).

## Single-context and multi-context repositories

**Single context (most repositories):** one `GLOSSARY.md` at the repository root.

**Several contexts:** a `GLOSSARY-MAP.md` at the repository root lists the contexts, where each one lives, and how they relate:

```markdown
# Glossary Map

## Contexts

- [Ordering](./src/ordering/GLOSSARY.md): receives and tracks customer orders
- [Billing](./src/billing/GLOSSARY.md): generates invoices and processes payments
- [Fulfillment](./src/fulfillment/GLOSSARY.md): manages warehouse picking and shipping

## Relationships

- **Ordering → Fulfillment**: Ordering emits `OrderPlaced` events; Fulfillment consumes them to start picking
- **Fulfillment → Billing**: Fulfillment emits `ShipmentDispatched` events; Billing consumes them to generate invoices
- **Ordering ↔ Billing**: shared types for `CustomerId` and `Money`
```

Decide which structure applies before you write:

- If `GLOSSARY-MAP.md` exists, read it to find the contexts.
- If only a root `GLOSSARY.md` exists, the repository has one context.
- If neither exists, create a root `GLOSSARY.md` when the first term is resolved.

When several contexts exist, infer which one the topic belongs to. If it is unclear, ask.
