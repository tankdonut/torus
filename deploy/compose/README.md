# Compose example: a deployed gateway agent

One `docker compose` file that runs a deployed conversational agent from the
stock torus image: fail-closed boot, content seeding, scheduled automations,
and the Telegram channel. The fixture under `agent/` is the minimal shape:
replace its content with your own, and the mounts and the boot contract stay.

## Layout

| Path | Role |
| --- | --- |
| `compose.agent.yml` | the gateway service (stock image, content mounts, named data volume) plus the optional LiteLLM sidecar |
| `agent/spec.json` | the agent spec (boot contract; unknown keys abort the boot) |
| `agent/automations/` | automation job files (markdown headers + prompt body) |
| `agent/skills/`, `agent/docs/`, `agent/workspace/` | seed sources (skills + docs replaced every boot, workspace seeded on first boot) |

## Run

```sh
docker compose -f deploy/compose/compose.agent.yml up -d gateway
curl http://127.0.0.1:4748/health
```

Zero environment is a valid state: without Telegram tokens the channel starts
inert (the `botToken` presence exception) and the gateway stays healthy;
without `GATEWAY_LITELLM_API_KEY` the fixture boots on the engine's default model
chain. The fixture's guarded MCP entry stays dropped while
`GATEWAY_MCP_TOKEN` is unset.

## The three boot proofs

1. **Invalid spec fails loud.** Add an unknown key to `agent/spec.json`
   (e.g. `"channels": {}`), restart, and read the log: the boot exits 1
   naming the JSON path. Remove the key to recover.
2. **Valid boot seeds and serves.** With the fixture as shipped, the boot
   materializes `workspace/`, `skills/`, and `docs/` into the `gateway-data`
   volume, writes the agent-dir config, and `/health` returns
   `{"ok": true, "version": "..."}`.
3. **Automation fire.** The `liveness` job runs on its `every: 30m` schedule
   as a session-free delegation; with the Telegram env unset its outcome is
   delivered nowhere (`no-deliver`) and its failure would surface as a
   failure alert on the log sink. Force it without waiting:
   restart with `--data` pointed at a host directory and use the scheduler
   state file, or shorten the job's `every` for the smoke.

## Going live on Telegram

1. Create a bot, put its token in `GATEWAY_TELEGRAM_BOT_TOKEN`, and your
   user id in `GATEWAY_TELEGRAM_ALLOWLIST_ID` (comma-separated for several).
2. `docker compose -f deploy/compose/compose.agent.yml up -d gateway` again;
   the channel leaves the inert state.
3. Operator smoke: message the bot on an allowlisted account; the reply
   arrives from the persistent session; a gated tool call (add a tool name
   to `approvals.gatedTools`) renders an approval card in chat and blocks
   until you answer it or the timeout denies.

## Adding the LiteLLM model layer

Start the sidecar (`--profile litellm`, plus `LITELLM_MASTER_KEY` and your
upstream keys in its config), then add to `agent/spec.json`:

```json
"model": {
  "primary": "litellm/gateway-model",
  "fallbacks": [],
  "compatible": [
    { "name": "litellm", "baseUrl": "http://litellm:4000", "apiKeyEnv": "GATEWAY_LITELLM_API_KEY" }
  ]
}
```

and set `GATEWAY_LITELLM_API_KEY` in the environment. The boot fails loud naming the
variable if it is missing. Pin the sidecar image by digest for production;
pin `ghcr.io/tankdonut/torus` to a release tag (never `latest`).
