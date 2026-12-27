# Gate irreversible writes on output taint

An autonomous agent's irreversible writes are gated on the output side, never on input trust. A write that publishes data somewhere it cannot be recalled is the moment to check what the data carries, because that check sees the data itself. Gating on the input side instead inspects the author and the transport, and both can be correct while the data is wrong. The shipped miniature of this principle is the tracker publish redaction in `extensions/tracker/core.ts` (`redactPathLines`): reads of private paths never reach the published surface, because publish strips path tokens from titles, notes, and prose before anything leaves the repository.

## Considered Options

- **Output taint on irreversible writes** (chosen): reads accumulate secrecy tags, a write to a public sink fails the taint check when the data it carries was read from a secret source, verdict and report artifacts live in a token-isolated merge plane, and bot approvals never count as human review.
- **Input integrity or author-trust filtering** (only untrusted authors' content reaches the agent): rejected on evidence from an upstream automation, gh-aw's `min-integrity:approved`, which leaked a private repository by design. Integrity filtering measures the author, not the data's sensitivity: a trusted author can paste a secret, and a secret can be the payload itself. Gateway filtering also does not see event payloads that bypass it, so the trust decision covers the transport it controls and nothing else. Author trust and bot flags stay useful for routing and review hygiene, but they say nothing about what a write would expose.

## Consequences

Write paths, not read paths, carry the gate: a publisher has to know where its output lands and refuse the landing when taint says the data is secret. Verdict and report artifacts live behind a token-isolated merge plane so a leaked credential in one artifact cannot read or approve another. Bot approvals never substitute for human review, because an automation that wrote the artifact cannot be the check on its own write. Trust signals remain as routing metadata; they lose any role in deciding what a write may publish.
