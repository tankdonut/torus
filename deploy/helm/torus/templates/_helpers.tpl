{{/*
Chart name: the chart's own name unless nameOverride is set.
*/}}
{{- define "torus.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Fully qualified app name: release name when it already contains the chart
name (so `helm install torus` yields `torus`, not `torus-torus`).
*/}}
{{- define "torus.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Chart label value: name-version.
*/}}
{{- define "torus.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Selector labels that every workload and service in the chart shares.
*/}}
{{- define "torus.selectorLabels" -}}
app.kubernetes.io/name: {{ include "torus.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
Common labels: selector labels plus chart, version, and manager metadata.
*/}}
{{- define "torus.labels" -}}
helm.sh/chart: {{ include "torus.chart" . }}
{{ include "torus.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Image reference: `repository@digest` when a digest is pinned (digests win:
they are immutable), else `repository:tag` with the tag falling back to the
chart's appVersion, which tracks the torus release.
*/}}
{{- define "torus.image" -}}
{{- if .Values.image.digest }}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest }}
{{- else }}
{{- printf "%s:%s" .Values.image.repository (.Values.image.tag | default .Chart.AppVersion) }}
{{- end }}
{{- end }}

{{/*
ServiceAccount name.
*/}}
{{- define "torus.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "torus.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
The container port `torus serve` listens on.
*/}}
{{- define "torus.servePort" -}}
{{- .Values.serve.port }}
{{- end }}

{{/*
Headless posture every torus process in this chart shares: the state root
lives on the chart's volume, and the permission mode comes from values.
*/}}
{{- define "torus.headlessEnv" -}}
- name: TORUS_HOME
  value: /var/lib/torus
- name: TORUS_PERMISSION_MODE
  value: {{ .Values.permissionMode | quote }}
{{- end }}

{{/*
Name of the kagent Harness this chart registers.
*/}}
{{- define "torus.kagent.harnessName" -}}
{{- .Values.kagent.harness.name | default (include "torus.fullname" .) }}
{{- end }}

{{/*
WorkerPool the Harness references. It must live in the Harness's namespace:
kagent's own chart installs `kagent-default` in the kagent namespace, and a
pool this chart creates is named after the release.
*/}}
{{- define "torus.kagent.workerPoolName" -}}
{{- if .Values.kagent.workerPool.create }}
{{- .Values.kagent.workerPool.name | default (include "torus.fullname" .) }}
{{- else }}
{{- .Values.kagent.workerPool.name | default "kagent-default" }}
{{- end }}
{{- end }}

{{- define "torus.kagent.workerServiceAccountName" -}}
{{- printf "%s-worker" (include "torus.kagent.workerPoolName" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "torus.kagent.agentName" -}}
{{- .Values.kagent.agent.name | default (include "torus.fullname" .) }}
{{- end }}

{{/*
The AgentTemplate the Agent references. A named object rather than an inline
body, so the kagent UI lists the Agent under a template of its own instead of
"inline" and other Agents can select the same definition.
*/}}
{{- define "torus.kagent.agentTemplateName" -}}
{{- printf "%s-template" (include "torus.kagent.agentName" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Snapshot prefix for the Harness. The bundled Agent Substrate store exposes one
bucket, `ate-snapshots`; each Harness takes a prefix under it.
*/}}
{{- define "torus.kagent.snapshotLocation" -}}
{{- .Values.kagent.harness.snapshotLocation | default (printf "s3://ate-snapshots/%s/" (include "torus.kagent.harnessName" .)) }}
{{- end }}

{{/*
The commit identity as four env entries. An identity without its email (or
the other way round) is refused here, so neither the serve Deployment nor
the Harness can end up with half of one.
*/}}
{{- define "torus.gitIdentityEnv" -}}
{{- $name := .Values.gitIdentity.name }}
{{- $email := .Values.gitIdentity.email }}
{{- if and $name $email }}
- name: GIT_AUTHOR_NAME
  value: {{ $name | quote }}
- name: GIT_AUTHOR_EMAIL
  value: {{ $email | quote }}
- name: GIT_COMMITTER_NAME
  value: {{ $name | quote }}
- name: GIT_COMMITTER_EMAIL
  value: {{ $email | quote }}
{{- else if or $name $email }}
{{- fail (printf "gitIdentity needs both name and email; %s is missing" (ternary "email" "name" (not $email))) }}
{{- end }}
{{- end }}

{{/*
The workspace bootstrap as one env entry. The JSON carries only the keys
that are set; a ref or install without a url, or an install other than npm,
is refused here.
*/}}
{{- define "torus.kagent.workspaceEnv" -}}
{{- $ws := .Values.kagent.harness.workspace | default dict }}
{{- if not $ws.url }}
{{- if $ws.ref }}
{{- fail "kagent.harness.workspace.ref requires url" }}
{{- end }}
{{- if $ws.install }}
{{- fail "kagent.harness.workspace.install requires url" }}
{{- end }}
{{- else }}
{{- $json := dict "url" $ws.url }}
{{- if $ws.ref }}
{{- $_ := set $json "ref" $ws.ref }}
{{- end }}
{{- if $ws.install }}
{{- if ne $ws.install "npm" }}
{{- fail (printf "kagent.harness.workspace.install must be npm, got %s" $ws.install) }}
{{- end }}
{{- $_ := set $json "install" $ws.install }}
{{- end }}
- name: KAGENT_TORUS_WORKSPACE_JSON
  value: {{ $json | toPrettyJson | quote }}
{{- end }}
{{- end }}

{{/*
Env of the sandboxed harness. Only /data survives a suspend, so torus state
lives under it. A question waits for a person through kagent, so approval
and automode dialogs wait a day rather than torus's two-minute default. The
`config` values reach the sandbox as a merge patch over the config the harness
binary renders, minus `serve`, which only the serve Deployment reads. The git
identity and the workspace bootstrap join the defaults beside them, and with
github.token set GH_TOKEN carries the placeholder `gateway`: the gateway
replaces the Authorization header whenever the request carries one, so the
value is inert, and it is what makes `gh` send the header at all. Entries
from values override a default of the same name.
*/}}
{{- define "torus.kagent.harnessEnv" -}}
{{- $env := dict "TORUS_HOME" "/data/torus" "TORUS_PERMISSION_MODE" .Values.permissionMode "TORUS_TRUST_DIALOG_TIMEOUT_MS" "86400000" }}
{{- $cfg := deepCopy (.Values.config | default dict) }}
{{- $_ := unset $cfg "serve" }}
{{- if not (empty $cfg) }}
{{- $_ := set $env "KAGENT_TORUS_CONFIG_JSON" (toPrettyJson $cfg) }}
{{- end }}
{{- $git := include "torus.gitIdentityEnv" . | fromYamlArray }}
{{- range $git }}
{{- $_ := set $env .name .value }}
{{- end }}
{{- $ws := include "torus.kagent.workspaceEnv" . | fromYamlArray }}
{{- range $ws }}
{{- $_ := set $env .name .value }}
{{- end }}
{{- range .Values.kagent.harness.env }}
{{- $_ := set $env .name .value }}
{{- end }}
{{- if .Values.github.token.secretName }}
{{- $_ := set $env "GH_TOKEN" "gateway" }}
{{- end }}
{{- range $name, $value := $env -}}
- name: {{ $name }}
  value: {{ $value | quote }}
{{ end -}}
{{- end }}

{{/*
The GitHub token as two EgressPolicy destinations with rules, one per origin
github reaches: api.github.com after `token ` (the header `gh` sends for
GH_TOKEN) and github.com after `Basic ` (the header git sends, whose value
the operator encodes into the Secret). The gateway replaces the header the
request already carries, so the clients' own placeholder values are inert and
no token value enters the chart.
*/}}
{{- define "torus.kagent.githubRules" -}}
{{- $token := .Values.github.token }}
- origin: https://api.github.com
  rules:
    - header: Authorization
      prefix: "token "
      secretKeyRef:
        name: {{ $token.secretName }}
        key: {{ $token.tokenKey }}
- origin: https://github.com
  rules:
    - header: Authorization
      prefix: "Basic "
      secretKeyRef:
        name: {{ $token.secretName }}
        key: {{ $token.gitKey }}
{{- end }}

{{/*
Preset origins as access-only EgressPolicy destinations: https:// prefixed
hosts, no rules. Given the preset names, in values order; the origins are the
tool and registry defaults the presets name (values.yaml comments them).
*/}}
{{- define "torus.kagent.egressDestinations" -}}
{{- $hosts := dict
	"github" (list "github.com" "api.github.com")
	"npm" (list "registry.npmjs.org")
	"golang" (list "dl.google.com" "proxy.golang.org" "sum.golang.org")
	"toolchains" (list "nodejs.org" "objects.githubusercontent.com" "get.helm.sh") }}
{{- range . }}
{{- range index $hosts . }}
- origin: https://{{ . }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Env names kagent injects into every harness; a Harness that sets one of them
fails to compile.
*/}}
{{- define "torus.kagent.reservedEnv" -}}
- KAGENT_BOOTSTRAP_JSON
- KAGENT_CONFIG_JSON
- KAGENT_AGENT_CARD_JSON
- SSL_CERT_FILE
- SSL_CERT_DIR
- REQUESTS_CA_BUNDLE
- AWS_CA_BUNDLE
- NODE_EXTRA_CA_CERTS
- CURL_CA_BUNDLE
- GIT_SSL_CAINFO
{{- end }}
