{{/*
Expand the name of the chart.
*/}}
{{- define "proctira.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "proctira.fullname" -}}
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
Create chart name and version as used by the chart label.
*/}}
{{- define "proctira.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "proctira.labels" -}}
helm.sh/chart: {{ include "proctira.chart" . }}
app.kubernetes.io/part-of: proctira-platform
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
{{- end }}

{{/*
Selector labels for a specific component
*/}}
{{- define "proctira.selectorLabels" -}}
app.kubernetes.io/name: {{ .name }}
app.kubernetes.io/instance: {{ .release }}
{{- end }}

{{/*
Create the name of the service account to use
*/}}
{{- define "proctira.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "proctira.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Return the image name for a service
*/}}
{{- define "proctira.image" -}}
{{- $registry := .global.imageRegistry -}}
{{- $repository := .image.repository -}}
{{- $tag := .image.tag | default .appVersion -}}
{{- /*
PRC-M599: when global.requireImmutableImageTags is true (staging/production
overlays) fail the render on an empty, default (Chart appVersion), `latest`
or otherwise mutable tag. Allowlist = check-no-latest-image-tags.sh forms
plus deploy.yml's CI tag `<gitsha>-<YYYYMMDDHHMMSS>`.
*/ -}}
{{- if .global.requireImmutableImageTags -}}
{{- $t := toString $tag -}}
{{- if or (eq $t "") (eq $t (toString .appVersion)) (eq $t "latest") (not (regexMatch "^(sha-pending|sha-[0-9a-f]{7,40}|[0-9a-f]{7,40}-[0-9]{14}|v?[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?)$" $t)) -}}
{{- fail (printf "PRC-M599: image %s has mutable or default tag %q; staging/production renders require sha-<gitsha>, <gitsha>-<timestamp>, semver (not the chart appVersion) or sha-pending" $repository $t) -}}
{{- end -}}
{{- end -}}
{{- $name := $repository -}}
{{- if $registry -}}
{{- $name = printf "%s/%s" $registry $repository -}}
{{- end -}}
{{- /*
PRC-M255: image.digest (set by tools/scripts/deploy-platform-helm.sh after
cosign verify) renders repository@digest, so the pods run the signed bytes.
*/ -}}
{{- with .image.digest -}}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" (toString .)) -}}
{{- fail (printf "PRC-M255: image.digest for %s must be sha256:<64 hex>, got %q" $repository (toString .)) -}}
{{- end -}}
{{- printf "%s@%s" $name . -}}
{{- else -}}
{{- printf "%s:%s" $name $tag -}}
{{- end -}}
{{- end }}

{{/*
Return the secret name to use
*/}}
{{- define "proctira.secretName" -}}
{{- if .Values.secrets.existingSecret }}
{{- .Values.secrets.existingSecret }}
{{- else }}
{{- include "proctira.fullname" . }}-secrets
{{- end }}
{{- end }}

{{/*
Return the configmap name
*/}}
{{- define "proctira.configmapName" -}}
{{- include "proctira.fullname" . }}-config
{{- end }}

{{/*
Pod-level security baseline shared by every platform Deployment.
Matches the active proctira-service chart and the uid/gid baked into Node images.
*/}}
{{- define "proctira.podSecurityContext" -}}
runAsNonRoot: true
runAsUser: 1001
runAsGroup: 1001
fsGroup: 1001
seccompProfile:
  type: RuntimeDefault
{{- end }}

{{/* Container-level least-privilege baseline. */}}
{{- define "proctira.containerSecurityContext" -}}
allowPrivilegeEscalation: false
readOnlyRootFilesystem: true
runAsNonRoot: true
runAsUser: 1001
capabilities:
  drop:
    - ALL
{{- end }}

{{/*
Track 2: keys the enabled templates read from the platform Secret. The
ExternalSecret copies exactly these (plus secrets.externalSecret.extraKeys).
Keep in sync with templates/dr/*.yaml and the worker Deployments.
*/}}
{{- define "proctira.platformSecretKeys" -}}
{{- $keys := list -}}
{{- if .Values.etlWorker.enabled -}}
{{- /* PRT-T02-1: JWT_SECRET_PREVIOUS is a required SM property that may be empty
outside a rotation, the same contract as the gateway's shared bundle. */ -}}
{{- $keys = concat $keys (list "DATABASE_URL" "RABBITMQ_URL" "KAFKA_BROKERS" "REDIS_URL" "JWT_SECRET" "JWT_SECRET_PREVIOUS") -}}
{{- end -}}
{{- if .Values.examDocumentWorker.enabled -}}
{{- $keys = concat $keys (list "DATABASE_URL" "RABBITMQ_URL") -}}
{{- end -}}
{{- if and .Values.dr.enabled .Values.dr.backup.enabled -}}
{{- $keys = append $keys .Values.dr.databaseUrlSecretKey -}}
{{- if .Values.dr.backup.encrypt.enabled -}}
{{- $keys = append $keys .Values.dr.backup.encrypt.secretKey -}}
{{- end -}}
{{- if .Values.dr.backup.offsite.enabled -}}
{{- $keys = concat $keys (list "S3_ACCESS_KEY" "S3_SECRET_KEY") -}}
{{- end -}}
{{- end -}}
{{- if and .Values.dr.enabled .Values.dr.phiRetention.enabled -}}
{{- $keys = append $keys .Values.dr.phiRetention.databaseUrlSecretKey -}}
{{- end -}}
{{- $keys = concat $keys (.Values.secrets.externalSecret.extraKeys | default list) -}}
{{- toJson ($keys | uniq | sortAlpha) -}}
{{- end -}}

{{/* Track 2: ClusterSecretStore name. */}}
{{- define "proctira.secretStoreName" -}}
{{- default (printf "proctira-%s" .Values.global.environment) .Values.secretStore.name -}}
{{- end -}}
