# torus chart

Helm chart for torus: the `torus serve` HTTP deployment, plus an optional kagent Harness that lets kagent run torus inside Agent Substrate sandboxes. The walkthrough, the Harness image contract, and the egress model are in [docs/kubernetes.md](../../../docs/kubernetes.md).

## Install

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
| `auth.existingSecret` | `""` | Secret with an `auth.json` key, mounted read-only at `~/.pi/agent/auth.json` |
| `persistence.home` | enabled, 1Gi | Claim for `/var/lib/torus` (`TORUS_HOME`) |
| `persistence.workspace` | disabled | Claim for `/workspace` |
| `networkPolicy.enabled` | `false` | Deny all ingress to the serve pod; add `ingress` rules to open it |
| `kagent.enabled` | `false` | Render the Harness and Agent, plus an EgressPolicy when `kagent.egress.destinations` is set |
| `kagent.harness.image` | `""` | Required with `kagent.enabled`: digest-pinned image implementing kagent's harness contract |
| `kagent.harness.command` | `[]` | Required with `kagent.enabled`: the harness server's entrypoint |
| `kagent.harness.env` | `[]` | Literal env for the sandboxed runtime; overrides `TORUS_HOME` and `TORUS_PERMISSION_MODE` by name |
| `kagent.workerPool.create` | `false` | Create a dedicated `ate.dev` WorkerPool instead of referencing `kagent-default` |

`values.yaml` documents every key. After editing templates, run `helm lint --strict --quiet deploy/helm/torus` and the chart's tests.
