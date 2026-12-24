# torus chart

Helm chart for torus: the `torus serve` HTTP deployment, plus an optional kagent Harness that lets kagent run torus inside Agent Substrate sandboxes. The walkthrough, the Harness image contract, and the egress model are in [docs/deploy/kubernetes.md](../../../docs/deploy/kubernetes.md).

## Install

The chart is published at <https://tankdonut.github.io/charts>, versioned by the torus release:

```sh
helm repo add tankdonut https://tankdonut.github.io/charts
helm repo update tankdonut
helm upgrade --install torus tankdonut/torus --namespace torus --create-namespace --wait
```

From a checkout of this repository instead:

```sh
helm install torus deploy/helm/torus --namespace torus --create-namespace --wait
kubectl --namespace torus logs deployment/torus | grep '^serve token:'
```

The second command prints the bearer token the server minted on first start; every route except `/health` needs it.

## Values

| Key | Default | Notes |
| --- | --- | --- |
| `image.digest` | `""` | `sha256:...`; wins over `tag`, which falls back to the chart's `appVersion` |
| `serve.enabled` | `true` | Render the serve Deployment, Service, config, and volumes |
| `permissionMode` | `auto` | `TORUS_PERMISSION_MODE` for every unattended session the chart spawns |
| `config` | `{}` | Extra sections of `config.json` (chains, automode, roster, ...); with `kagent.enabled` they also reach the sandbox as `KAGENT_TORUS_CONFIG_JSON`, a merge patch without `serve` |
| `auth.existingSecret` | `""` | Secret with an `auth.json` key, mounted read-only at `~/.pi/agent/auth.json` |
| `persistence.home` | enabled, 1Gi | Claim for `/var/lib/torus` (`TORUS_HOME`) |
| `persistence.workspace` | disabled | Claim for `/workspace` |
| `networkPolicy.enabled` | `false` | Deny all ingress to the serve pod; add `ingress` rules to open it |
| `kagent.enabled` | `false` | Render the Harness and Agent, plus an EgressPolicy when `kagent.egress.destinations` is set |
| `kagent.harness.image` | `""` | Required with `kagent.enabled`: digest-pinned image implementing kagent's harness contract; `./make.sh harness-image` prints the reference of the published one |
| `kagent.harness.command` | `[]` | Required with `kagent.enabled`: the kagent harness server's entrypoint, `["tini", "--", "/usr/local/bin/kagent-torus"]` in the published image |
| `kagent.harness.env` | `[]` | Literal env for the sandboxed runtime; overrides `TORUS_HOME`, `TORUS_PERMISSION_MODE`, `TORUS_TRUST_DIALOG_TIMEOUT_MS` (default `86400000`), and `KAGENT_TORUS_CONFIG_JSON` by name |
| `gitIdentity` | `{}` | Optional `name` and `email` rendered as the four `GIT_AUTHOR_*`/`GIT_COMMITTER_*` env entries on the serve Deployment and the Harness; both keys or neither: one without the other fails at render |
| `kagent.harness.resources` | unset | Optional CPU and memory for the sandboxed Harness container (`resources.cpu`, `resources.memory`); unset leaves kagent's defaults |
| `kagent.harness.workspace` | unset | Optional workspace bootstrap rendered as `KAGENT_TORUS_WORKSPACE_JSON`: `{url, ref?, install?}`; `ref`/`install` require `url` and `install` is `npm` only; other shapes fail at render |
| `github.token` | `""` | Optional Secret reference (`secretName`, key defaults `token`/`git`) rendering the sandbox's gateway rules and the serve Deployment's `GH_TOKEN`; no token value ever enters the chart |
| `kagent.egress.presets` | `[]` | Optional preset names rendered as access-only destinations: `github`, `npm`, `golang`, `toolchains`; unknown names fail at render |
| `kagent.workerPool.create` | `false` | Create a dedicated `ate.dev` WorkerPool instead of referencing `kagent-default` |

`values.yaml` documents every key. After editing templates, run `helm lint --strict --quiet deploy/helm/torus` and the chart's tests.

## kagent Harness

With `kagent.enabled=true` the chart registers a `byo` kagent Harness; the walkthrough is in [docs/deploy/kubernetes.md](../../../docs/deploy/kubernetes.md#register-torus-as-a-kagent-harness). The chart is bring-your-own-image, so `kagent.harness.image` and `kagent.harness.command` are required. `./make.sh harness-image` prints the digest-pinned reference of the published `ghcr.io/tankdonut/torus-kagent`, whose entrypoint is `tini -- /usr/local/bin/kagent-torus`:

```sh
helm install torus deploy/helm/torus --namespace kagent \
  --set serve.enabled=false \
  --set kagent.enabled=true \
  --set kagent.harness.image=$(./make.sh harness-image) \
  --set 'kagent.harness.command[0]=tini' \
  --set 'kagent.harness.command[1]=--' \
  --set 'kagent.harness.command[2]=/usr/local/bin/kagent-torus'
```

The published image supports three kagent model providers; a `base_url` on the ModelConfig replaces the default:

| kagent `provider` | torus api | Default `baseUrl` |
| --- | --- | --- |
| `openai` | `openai-completions` | `https://api.openai.com/v1` |
| `anthropic` | `anthropic-messages` | `https://api.anthropic.com` |
| `gemini` | `google-generative-ai` | `https://generativelanguage.googleapis.com` |

- **`config` in the sandbox**: with any key other than `serve`, the chart renders the value as `KAGENT_TORUS_CONFIG_JSON`. The harness binary applies it as a JSON merge patch (RFC 7386) over its own config: objects merge key by key, arrays and scalars replace, and `null` deletes. `automode.ask` is a list, so the chart's value is the whole list.
- **Dialog timeout**: `TORUS_TRUST_DIALOG_TIMEOUT_MS` defaults to `86400000` (24 hours) on the Harness, because a question waits for a person through kagent; torus alone gives a dialog 120000 (two minutes). Override it through `kagent.harness.env` by name.
- **Dialogs**: only `select` dialogs are bridged to kagent (automode's question is one); `confirm`, `input`, and `editor` requests are cancelled so the turn continues. A question interrupted by a suspend cannot be answered (kagent rejects it with `runtime has no parked turn to continue`): send a new message to continue the session.
