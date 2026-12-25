# Kubernetes

The torus Helm chart deploys two things, together or apart: the `torus serve` HTTP server as a regular Deployment, and a kagent Harness that lets kagent run torus inside Agent Substrate sandboxes. This page covers installing the chart, reaching the server, wiring provider auth, and the kagent registration: what the chart renders, what the Harness image must implement, and how egress and credentials reach a sandboxed runtime.

## Install the chart

The chart is published at <https://tankdonut.github.io/charts> when a torus release is tagged, under the release's version. You need Helm 3 or newer and a cluster with a default StorageClass.

```sh
helm repo add tankdonut https://tankdonut.github.io/charts
helm repo update tankdonut
helm upgrade --install torus tankdonut/torus --namespace torus --create-namespace --wait
```

To install straight from a checkout instead:

```sh
git clone https://github.com/tankdonut/torus.git && cd torus
helm install torus deploy/helm/torus --namespace torus --create-namespace --wait
```

The default values pull `ghcr.io/tankdonut/torus` at the chart's `appVersion`, which tracks the torus release. Set `image.digest` to pin an immutable pull instead.

| Object | Purpose |
| --- | --- |
| `Deployment/torus` | One replica of `torus serve`, recreated rather than rolled because the home volume is ReadWriteOnce |
| `Service/torus` | ClusterIP on port 80, forwarding to the serve port |
| `ConfigMap/torus` | `config.json`: the `serve` section from the chart's `serve.*` values plus any sections you set under `config` |
| `PersistentVolumeClaim/torus-home` | `TORUS_HOME` at `/var/lib/torus`: the serve token, trigger state, and delegation logs survive restarts |
| `ServiceAccount/torus` | The pod identity; it carries no RBAC |

Set `persistence.workspace.enabled=true` to give the working tree at `/workspace` a claim as well.

## Reach the server

`torus serve` binds `0.0.0.0` in the pod and mints its bearer token into the home volume on first start ([serve.md](../reference/serve.md)). Read the token, then port-forward:

```sh
kubectl --namespace torus logs deployment/torus | grep '^serve token:'
kubectl --namespace torus port-forward service/torus 4747:80
curl -s http://127.0.0.1:4747/health
```

Only `/health` answers without `Authorization: Bearer <token>`; whoever holds the token can spend the account's models. Keep the Service cluster-internal, and enable `networkPolicy.enabled` to deny all ingress until you add rules that admit specific callers.

## Provider auth

Two ways, both described for the container in [container.md](container.md):

- Mount a Secret that holds the pi credential file under the key `auth.json` and name it in `auth.existingSecret`; the chart mounts it read-only at `~/.pi/agent/auth.json`.
- Pass provider env vars such as `ZAI_API_KEY`, or `RADIUS_API_KEY` for a Radius service account, through `extraEnv`, pointing each at a Secret with `valueFrom.secretKeyRef`.

Every session the server spawns runs unattended, so the chart sets `TORUS_PERMISSION_MODE=auto` (see [Permission modes](../guides/getting-started.md#permission-modes)). Set `permissionMode: default` to keep the built-in gate, under which a headless session cannot approve a tool call that needs a prompt. Automode's residual risks are in [SECURITY.md](../../SECURITY.md).

## Register torus as a kagent Harness

kagent runs each agent as a sandboxed actor on Agent Substrate. A third-party runtime joins through a `Harness` of the `byo` kind: kagent starts the Harness image inside the sandbox, dials it over gRPC, and keeps `/data` across suspend and resume. Set `kagent.enabled=true` and the chart renders the objects kagent and Agent Substrate need, in the release namespace:

| Object | Carries |
| --- | --- |
| `Harness/<release>` | The `byo` kind with your digest-pinned image and command, the env described below, the WorkerPool reference, and the snapshot prefix |
| `Agent/<release>` | Selects the Harness and references the `AgentTemplate/<release>-template` by name |
| `AgentTemplate/<release>-template` | The Agent's portable behavior: description, optional `modelConfig`, and your `template` overlay (systemPrompt, tools, skills, ...), as a named object other Agents can select too |
| `EgressPolicy/<release>` | The origins you list under `kagent.egress.destinations`; the Agent selects it |
| `WorkerPool/<release>` | Only with `kagent.workerPool.create=true`: a dedicated pool in the release namespace |

The Harness env carries `TORUS_HOME=/data/torus` and `TORUS_PERMISSION_MODE` from `permissionMode`. It also carries `TORUS_TRUST_DIALOG_TIMEOUT_MS` and, when `config` is set, `KAGENT_TORUS_CONFIG_JSON`; both are described under [The published harness image](#the-published-harness-image). Entries in `kagent.harness.env` override a default of the same name. Snapshots land under `s3://ate-snapshots/<Harness name>/`, a prefix in the bucket of Substrate's bundled store; set `kagent.harness.snapshotLocation` when your store differs.

The Harness env can also carry the repository to clone into the workspace and the git identity to commit with. `kagent.harness.workspace` renders `KAGENT_TORUS_WORKSPACE_JSON` (a `url`, an optional `ref`, and an optional `install: npm`), which the adapter clones on boot and installs when the lockfile changes; `ref` or `install` require `url`, and any other `install` value is refused at render. `gitIdentity.name` and `gitIdentity.email` render the four `GIT_AUTHOR_*` and `GIT_COMMITTER_*` entries on the Harness and the serve Deployment; both keys or neither, so an identity is never half-rendered. `kagent.harness.resources` sets the Harness container's CPU and memory; unset leaves kagent's defaults.

```yaml
serve:
  enabled: false
kagent:
  enabled: true
  harness:
    image: ghcr.io/tankdonut/torus-kagent@sha256:<64 hex>
    command: ["tini", "--", "/usr/local/bin/kagent-torus"]
    env:
      - name: ZAI_API_KEY
        value: kagent-credential-injected
  egress:
    destinations:
      - origin: https://llm-gateway.models.svc:4000
        authentication:
          header: Authorization
          prefix: "Bearer "
          secretKeyRef:
            name: llm-gateway-key
            key: OPENAI_API_KEY
```

Install it into the kagent namespace. With the shared pool (`kagent.workerPool.create=false`) the Harness references `kagent-default`, the pool kagent's own chart offers under `substrateWorkerPool.create`; a Harness may reference only a pool in its own namespace, so install this release where that pool lives.

```sh
helm install torus deploy/helm/torus --namespace kagent -f values.yaml
```

### What the Harness image must implement

The contract is kagent's, documented in [Bring your own agent](https://kagent.dev/docs/kagent/latest/agents/bring-your-own-agent/). The rows below are the parts the chart depends on.

| Requirement | Detail |
| --- | --- |
| Image reference | Pinned by `@sha256:` digest; the Harness CRD rejects any other form |
| Command | `kagent.harness.command` is required; kagent runs it as the container entrypoint |
| A2A service | gRPC `lf.a2a.v1.A2AService` on port 80; an image that speaks A2A only over JSON-RPC is not reached |
| Readiness | `GET /readyz` on port 8081, served only after the A2A listener is bound |
| Configuration | Fetch the bootstrap bundle that the `KAGENT_BOOTSTRAP_JSON` descriptor names from the control plane; no config file is mounted |
| Durable state | Write under `/data`, the one directory a suspend keeps |
| Egress TLS | Trust the bundle kagent projects and names through `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, and the other CA variables |

### The published harness image

`ghcr.io/tankdonut/torus-kagent` implements the contract: the torus image plus `kagent-torus`, the adapter built from [`adapters/kagent`](../../adapters/kagent/Dockerfile). Every torus release publishes it, and `./make.sh harness-image` resolves a tag to the digest-pinned reference the Harness needs. The tag defaults to the package.json version of your checkout; pass `latest` for the tip of main. The chart stays bring-your-own-image, so `kagent.harness.image` has no default and `kagent.harness.command` is required:

```sh
helm install torus deploy/helm/torus --namespace kagent \
  --set serve.enabled=false \
  --set kagent.enabled=true \
  --set kagent.harness.image=$(./make.sh harness-image) \
  --set 'kagent.harness.command[0]=tini' \
  --set 'kagent.harness.command[1]=--' \
  --set 'kagent.harness.command[2]=/usr/local/bin/kagent-torus'
```

The adapter supports three of kagent's model providers. The `ModelConfig` your Agent selects names one of them, and the adapter rejects any other provider by name:

| kagent `provider` | torus api | Default `baseUrl` |
| --- | --- | --- |
| `openai` | `openai-completions` | `https://api.openai.com/v1` |
| `anthropic` | `anthropic-messages` | `https://api.anthropic.com` |
| `gemini` | `google-generative-ai` | `https://generativelanguage.googleapis.com` |

A `base_url` on the ModelConfig replaces the default. The model runs as the torus model `kagent-<provider>/<model>`, and the session-title and permission models are pinned to it.

The `config` values reach the sandbox too. When they hold any key other than `serve`, the chart renders them as `KAGENT_TORUS_CONFIG_JSON`. The adapter applies that value as a JSON merge patch (RFC 7386) over the config it writes for the kagent model: objects merge key by key, arrays and scalars replace, and `null` deletes. A list you set is the whole list: a merge patch replaces `automode.ask` wholesale rather than appending to it, so name every pattern you want allowed.

`TORUS_TRUST_DIALOG_TIMEOUT_MS` bounds how long automode and sandbox approval dialogs wait before auto-denying ([configuration.md](../reference/configuration.md)). torus defaults to 120000 (two minutes); the chart sets 86400000 (24 hours) for the sandbox, because a question waits for a person through kagent. Override it through `kagent.harness.env` by name.

The dialog bridge has two limitations:

- Only `select` dialogs are bridged to kagent, as an `input-required` task; automode's question is one. `confirm`, `input`, and `editor` requests are cancelled so the turn continues.
- A question interrupted by a suspend cannot be answered: kagent rejects the answer with `runtime has no parked turn to continue`. Send a new message to continue the session.

Env vars on the kagent Harness are literals (`name` and `value`). kagent rejects the names it injects itself, and the chart refuses them up front. The sandbox allows 32 env vars in total, kagent's own included, so the chart caps `kagent.harness.env` at 16.

The harness image carries `gh` and the git credential helper, so `gh` and `git` need one secret: `GH_TOKEN`. Keep it out of `kagent.harness.env`, because every entry is a literal stored in the kagent Harness object. The chart delivers the token through kagent's egress gateway: set `github.token.secretName` to a Secret whose `tokenKey` (default `token`) holds a fine-grained personal access token, and the gateway replaces the `Authorization` header `gh` and `git` already send, so no token value enters the chart or the sandbox. GitHub access from a sandbox follows the egress and credential rules under [Develop a repository in the sandbox](#develop-a-repository-in-the-sandbox). Commit identity is not a secret: set `gitIdentity.name` and `gitIdentity.email`, which render the four `GIT_AUTHOR_*` and `GIT_COMMITTER_*` entries on both the Harness and the serve Deployment; `kagent.harness.env` stays available for any other literal env entry.

### Worker pool placement

kagent places an actor on a pool by two labels, `kagent.dev/worker-pool-name` and `kagent.dev/worker-pool-namespace`, matched across the cluster. A pool the chart creates carries both and names itself, whatever you add under `kagent.workerPool.labels`. Create one to give torus its own workers (another replica count, `template.resources`, or `nodeSelector`), and keep it in the release namespace.

### Egress and credentials

A sandbox starts with no outbound access. kagent infers the origins of the Agent's `ModelConfig` and tool hosts, and everything else comes from the `EgressPolicy` the Agent selects. The gateway injects credentials per origin: the runtime sends a placeholder in the named header (`kagent-credential-injected` in the example), and Substrate's egress gateway replaces it with the Secret's value. The key itself does not enter the sandbox.

A Harness outside the kagent namespace needs one more grant: extend the Substrate release's `credentialProvider.namespacePolicies` with an entry whose `atespace` and `allowedNamespaces` both name your namespace. Without it no Secret-backed credential resolves there.

### Develop a repository in the sandbox

One values file wires the sandbox for development work: it clones its workspace from GitHub, installs from the npm registry, and reaches the Go and toolchain downloads, all through the egress gateway with the token routed by Secret reference. The presets name these origins:

| Preset | Origins |
| --- | --- |
| `github` | `https://github.com`, `https://api.github.com` |
| `npm` | `https://registry.npmjs.org` |
| `golang` | `https://dl.google.com`, `https://proxy.golang.org`, `https://sum.golang.org` |
| `toolchains` | `https://nodejs.org`, `https://objects.githubusercontent.com`, `https://get.helm.sh` |

```yaml
kagent:
  enabled: true
  harness:
    image: "" # ./make.sh harness-image prints the digest-pinned reference
    command: ["tini", "--", "/usr/local/bin/kagent-torus"]
    resources:
      cpu: "2"
      memory: 8Gi
    workspace:
      url: https://github.com/you/your-repo.git
      ref: main
      install: npm
  egress:
    presets: [npm, golang, toolchains]
github:
  token:
    secretName: my-github-token
gitIdentity:
  name: Your Name
  email: you@example.test
```

The Secret lives in the release namespace and carries two keys: `token`, a fine-grained personal access token the gateway sends to `https://api.github.com` with the header prefix `"token "` (the header `gh` sends), and `git`, the Basic value git sends, the base64 of `x-access-token:` followed by the token. GitHub's git endpoints answer only to the Basic shape, so encode it as documented:

```sh
PAT=$(gh auth token)
kubectl --namespace <release namespace> create secret generic my-github-token \
  --from-literal=token="$PAT" \
  --from-literal=git="$(printf 'x-access-token:%s' "$PAT" | base64 -w0)"
```

The `github` preset is absent on purpose: with `github.token` set, the token's two rule destinations (`https://api.github.com` with the prefix `"token "`, `https://github.com` with the prefix `"Basic "`) already cover GitHub, and the preset contributes nothing beside them. `npm`, `golang`, and `toolchains` render their origins as access-only destinations with no rules, so the registries and download hosts the toolchains reach are granted without credentials.

## Render without a cluster

```sh
helm lint --strict --quiet deploy/helm/torus
helm template torus deploy/helm/torus
```

The chart's tests render the same shapes and check the cross-references between them (`tests/helm-chart.test.mjs`); they skip when `helm` is not on your `PATH`.
