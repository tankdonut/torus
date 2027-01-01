---
name: position-review
cron: 15 16 * * 1-5
deliver: no-deliver
trigger-script: /usr/local/bin/review-gate.sh
---

Review open positions and close with NO_REPLY.
