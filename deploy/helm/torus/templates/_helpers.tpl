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
Env of the sandboxed harness. Only /data survives a suspend, so torus state
lives under it. A question waits for a person through kagent, so approval
and automode dialogs wait a day rather than torus's two-minute default. The
`config` values reach the sandbox as a merge patch over the config the harness
binary renders, minus `serve`, which only the serve Deployment reads. Entries
from values override a default of the same name.
*/}}
{{- define "torus.kagent.harnessEnv" -}}
{{- $env := dict "TORUS_HOME" "/data/torus" "TORUS_PERMISSION_MODE" .Values.permissionMode "TORUS_TRUST_DIALOG_TIMEOUT_MS" "86400000" }}
{{- $cfg := deepCopy (.Values.config | default dict) }}
{{- $_ := unset $cfg "serve" }}
{{- if not (empty $cfg) }}
{{- $_ := set $env "KAGENT_TORUS_CONFIG_JSON" (toPrettyJson $cfg) }}
{{- end }}
{{- range .Values.kagent.harness.env }}
{{- $_ := set $env .name .value }}
{{- end }}
{{- range $name, $value := $env -}}
- name: {{ $name }}
  value: {{ $value | quote }}
{{ end -}}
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
