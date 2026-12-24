# Initiative — Harbor release pipeline

Created: 2026-11-04
Status: active

Destination: Harbor ships signed, self-contained releases from one CI run, with an update feed for every minor release.

Scope: the release job, the signing step, the feed, the update channel, and the crash-report transport.

Non-goals: a plugin registry and a storefront listing; the decision log records why each was dropped.

## Items

- R1. Pick the crash-report transport — planned
  The transport decides how much crash context a report can carry, and every channel after it inherits that limit.
  Type: research
  Note: candidates are a hosted endpoint and a mailto address; compare what each reveals about a crash
- R2. Grill the maintainers on update-prompt behavior — planned
  Type: grilling
  Depends: R1
- R3. Ship the auto-update channel behind a flag — planned
  Plan: check the feed on startup and stage updates behind a flag for one minor release
  Type: task
  Depends: R2, R4
- R4. Generate the release feed from the manifest — in-flight
  Plan: derive the feed from the release manifest inside the release job; the template is reviewed in the packaging channel before v0.4.0
  Type: prototype
  Depends: R6, R7
- R5. Storefront listing on Windows — deferred
  Note: blocked on a signed organization account for the storefront; revisit when the maintainers' paperwork clears
  Depends: R7
- R6. Adopt the self-contained archive layout — done
  Evidence: v0.3.0 shipped as one tarball per platform; fresh-install checks passed on Linux and macOS
  Decision: D1
- R7. Sign the archives inside the release job — done
  Evidence: signing key rotated into the release pipeline; the install script verifies signatures since v0.3.1
  Depends: R6
- R8. Plugin registry — dropped
  Decision: D2

## Now / Next / Later

- Now: R1, R4
- Next: R2, R3
- Later: none

## Decision log

- D1 (2026-11-04): Adopted this initiative: Harbor ships as a self-contained, signed binary first; channels follow; each channel lands as its own plan run
- D2 (2026-11-15): Dropped the plugin registry: no third-party plugins exist yet and the feed can list them if some appear; revisit on the first real plugin
