# ADR format

An ADR (architecture decision record) holds one decision, the context it was made in, and the reasons for it. This page defines where ADRs live and how they are numbered, the minimal template with its optional sections, the decisions that qualify, and what happens when a decision changes.

## Storage

ADRs live in `docs/adr/`, one file per decision, named `NNNN-slug.md` with a four-digit number: `0001-event-sourced-orders.md`, `0002-postgres-for-write-model.md`. Create the directory when the first ADR is written, not before. In a repository with several contexts, the root `docs/adr/` holds system-wide decisions and `src/<context>/docs/adr/` holds the decisions of that context alone.

To number a new ADR, scan `docs/adr/` for the highest existing number and add one.

## Template

```markdown
# {Short title of the decision}

{One to three sentences: the context, what was decided, and why.}
```

That is the whole of it. An ADR can be one paragraph. Its value is in recording that a decision was made and why, not in filling out sections.

## Optional sections

Add a section only when it carries something the opening paragraph cannot hold. Most ADRs need neither. Each one is a `##` heading below the opening paragraph:

- **Considered Options**: the alternatives that were rejected, when the rejection is worth remembering.
- **Consequences**: downstream effects that are not obvious from the code.

An ADR with both, written where an earlier record has been superseded:

```markdown
# Store the write model as an event stream

An audit must be able to reconstruct an Order as it stood on any past date. We store the write model as an append-only event stream and project the read model into Postgres, because a row that is updated in place keeps only its latest state.

## Considered Options

- **Event stream with a projected read model** (chosen): each past state stays reachable, at the cost of a projection to maintain.
- **Rows updated in place**: what we did until this record, dropped because an update erases the state it replaced.
- **Nightly snapshots**: cheaper to store; rejected because a snapshot can miss a change between two captures.

## Consequences

A new event type changes the contract for each consumer of the stream, so each one ships with a compatibility note.
```

## When to offer an ADR

Offer an ADR only when all three conditions hold:

1. **Hard to reverse**: changing your mind later costs real work.
2. **Surprising without context**: a future reader of the code will ask why it was done this way.
3. **The result of a real trade-off**: there were genuine alternatives, and one was chosen for specific reasons.

If a decision is cheap to reverse, skip the record: it gets reversed without ceremony. If nothing about it surprises, it raises no question to answer. If there was no real alternative, there is nothing to record beyond the obvious choice.

What passes the bar:

- **Architectural shape**: "We use a monorepo." "The write model is event-sourced, and the read model is projected into Postgres."
- **Integration patterns between contexts**: "Ordering and Billing communicate through domain events, not synchronous HTTP."
- **Technology choices that carry lock-in**: the database, the message bus, the auth provider, the deployment target. Libraries do not qualify unless swapping one out would take a quarter.
- **Boundary and scope decisions**: "Customer data is owned by the Customer context; other contexts reference it by ID only." The explicit refusals matter as much as the grants.
- **Deliberate deviations from the obvious path**: "We write SQL by hand instead of an ORM because X." Anything where a reasonable reader would assume the opposite. These stop the next engineer from "fixing" something that was deliberate.
- **Constraints not visible in the code**: "We cannot use AWS because of compliance requirements." "Response times must stay under 200 ms because of the partner API contract."
- **Rejected alternatives when the rejection is non-obvious**: if GraphQL was considered and REST chosen for subtle reasons, record it. Otherwise someone will suggest GraphQL again in six months.

## When a decision changes

The code says what the system does and remains the source of truth for that. An ADR adds why. When the code moves on from a decision, never rewrite the old ADR to match. Instead:

1. Write a new ADR for the new decision, with the next number.
2. Record the old approach in the new ADR's Considered Options: what was done, and why it was dropped.
3. Delete the old ADR; the history stays in git.

The new record supersedes the old one. Also delete any ADR that fails the bar above.
