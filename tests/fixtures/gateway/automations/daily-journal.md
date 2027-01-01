---
name: daily-journal
cron: 2 9 * * *
deliver: announce
topic-env: GATEWAY_TELEGRAM_TOPIC_DAILY
tools: read,write,edit,exec,memory_search
---

Read {{JOURNAL}}/tent-state.json first. If active_run.crop is empty, reply with exactly
NO_REPLY (case-sensitive) and nothing else. Otherwise begin your message with the exact
prefix "📅 [daily]" so the grower can identify the source at a glance. Generate a daily
summary of yesterday's environment readings, any anomalies, actions taken, and upcoming
tasks, then post it. Rules: (1) ALWAYS post exactly one summary message, never reply
NO_REPLY; if data is missing, post the summary and state the data gap explicitly. (2)
Get yesterday's Environment Log rows by grepping journal files in {{JOURNAL}}/ for
yesterday's date; rows are matched by the date column, not by filename. (3) Current
stage and status come from {{JOURNAL}}/tent-state.json. (4) Append the summary under
the Weekly Summaries section of the active journal file. (5) Post the summary as a
single message to Telegram. Review pest thresholds from
{{DOCS}}/operations/pest-management.md before writing the anomalies section. Use the
grow-journal skill.
