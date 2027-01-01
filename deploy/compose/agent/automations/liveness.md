---
name: liveness
every: 30m
deliver: no-deliver
---
Gateway liveness check. Do nothing unless something is genuinely wrong or needs the operator's attention; in that case say exactly what and where. Otherwise reply NO_REPLY - this poll exists so a failed schedule or a dead model layer surfaces as a failure alert, not as silence.
