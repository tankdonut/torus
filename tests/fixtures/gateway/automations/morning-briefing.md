---
name: morning-briefing
cron: 0 9 * * *
deliver: no-deliver
model: litellm/glm-5.3-flash
---

## Context

**Delivery.** You never write the message. The platform builds most of it
and renders all of it: call `announce_report` with
`automation="morning-briefing"` once per run and the server delivers the
formatted briefing to the Telegram briefings topic. The final reply of
every run is exactly `NO_REPLY`; the platform delivers nothing from the
reply, and no message tool exists on this job.

**Server-authored report.** Call `get_report_draft` with
`automation="morning-briefing"` first. The platform has already built the
sections whose every input it owns, from its own tools.

**Your sections.** Only what the draft lists under `open_sections`:
Events (upcoming economic events) and Scanner (one line from
`list_unresearched_opportunities`).

## Task

1. Call `get_report_draft` with `automation="morning-briefing"`; read the
   server sections and the gaps.
2. Gather your two sections: the economic calendar for Events, and one
   `list_unresearched_opportunities` call for the Scanner line.
3. Call `announce_report` with `automation="morning-briefing"`, a
   `sections` entry for each of Events and Scanner that has data.
4. Final step of every run: call `trade-agent__report_heartbeat` with
   `automation="morning-briefing"`, then reply with exactly `NO_REPLY`.

## Constraints

1. Never invent a value a tool did not return; a section with no data is
   skipped, never padded with a guess.
