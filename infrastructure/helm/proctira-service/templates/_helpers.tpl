{{- define "proctira-service.fullname" -}}
{{- printf "proctira-%s" .Values.service.name | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "proctira-service.selectorLabels" -}}
app.kubernetes.io/name: {{ .Values.service.name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "proctira-service.labels" -}}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version | replace "+" "_" }}
{{ include "proctira-service.selectorLabels" . }}
app.kubernetes.io/part-of: proctira-platform
app.kubernetes.io/managed-by: {{ .Release.Service }}
proctira.io/environment: {{ .Values.environment | quote }}
{{- end -}}

{{- define "proctira-service.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "proctira-service.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Name of the Kubernetes Secret that External Secrets Operator materialises.
The Deployment mounts it via envFrom, so the app never sees the provider.
*/}}
{{- define "proctira-service.externalSecretTarget" -}}
{{- default (printf "%s-env" (include "proctira-service.fullname" .)) .Values.externalSecret.targetName -}}
{{- end -}}

{{/* Resolve a service-profile probe path with legacy healthPath fallback. */}}
{{- define "proctira-service.livenessPath" -}}
{{- $profile := index .Values.serviceProfiles .Values.service.name | default dict -}}
{{- $legacy := default .Values.livenessPath (get $profile "healthPath") -}}
{{- default $legacy (get $profile "livenessPath") -}}
{{- end -}}

{{- define "proctira-service.readinessPath" -}}
{{- $profile := index .Values.serviceProfiles .Values.service.name | default dict -}}
{{- $legacy := default .Values.readinessPath (get $profile "healthPath") -}}
{{- default $legacy (get $profile "readinessPath") -}}
{{- end -}}

{{- define "proctira-service.startupPath" -}}
{{- $profile := index .Values.serviceProfiles .Values.service.name | default dict -}}
{{- $legacy := default .Values.startupPath (get $profile "healthPath") -}}
{{- default $legacy (get $profile "startupPath") -}}
{{- end -}}

{{/*
Whether Prometheus scrape annotations are emitted: metrics.enabled unless the
service profile opts out (Next.js apps expose no /metrics).
*/}}
{{- define "proctira-service.metricsEnabled" -}}
{{- $profile := index .Values.serviceProfiles .Values.service.name | default dict -}}
{{- if and .Values.metrics.enabled (ne (toString (get $profile "metrics")) "false") -}}true{{- end -}}
{{- end -}}

{{/*
W1-SEC-07: production metrics must use the chart's Secret-backed bearer and a
specific monitoring peer. The application also rejects METRICS_PUBLIC=1, but
render-time validation prevents known-unsafe manifests from being produced.
*/}}
{{- define "proctira-service.validateMetrics" -}}
{{- $metricsEnabled := eq (include "proctira-service.metricsEnabled" .) "true" -}}
{{- if and $metricsEnabled (ne .Values.metrics.path "/metrics") -}}
{{- fail "W1-SEC-07: metrics.path must be /metrics to match the application route" -}}
{{- end -}}
{{- if and (eq .Values.environment "production") (eq (toString (get .Values.env "METRICS_PUBLIC")) "1") -}}
{{- fail "W1-SEC-07: METRICS_PUBLIC=1 is forbidden in production" -}}
{{- end -}}
{{- if and (eq .Values.environment "production") (hasKey .Values.env "METRICS_BEARER_TOKEN") -}}
{{- fail "W1-SEC-07: production METRICS_BEARER_TOKEN must come from metrics.bearerTokenSecret, not plaintext values" -}}
{{- end -}}
{{- if and (eq .Values.environment "production") $metricsEnabled -}}
{{- if empty .Values.metrics.bearerTokenSecret.name -}}
{{- fail "W1-SEC-07: production metrics require metrics.bearerTokenSecret.name" -}}
{{- end -}}
{{- if empty .Values.metrics.bearerTokenSecret.key -}}
{{- fail "W1-SEC-07: production metrics require metrics.bearerTokenSecret.key" -}}
{{- end -}}
{{- if not .Values.networkPolicy.enabled -}}
{{- fail "W1-SEC-07: production metrics require NetworkPolicy" -}}
{{- end -}}
{{- if not .Values.metrics.networkPolicy.enabled -}}
{{- fail "W1-SEC-07: production metrics require the scrape-specific NetworkPolicy peer" -}}
{{- end -}}
{{- if empty .Values.metrics.networkPolicy.podSelector.matchLabels -}}
{{- fail "W1-SEC-07: production metrics require a non-empty Prometheus pod selector" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{/*
PRC-M279: keys this workload may take from externalSecret.sharedRemoteKey.
Fails the render when the service has no allowlist entry (fail closed).
*/}}
{{- define "proctira-service.externalSecretKeys" -}}
{{- if .Values.externalSecret.sharedRemoteKey -}}
{{- $keys := .Values.externalSecret.serviceKeys | default dict -}}
{{- if not (hasKey $keys .Values.service.name) -}}
{{- fail (printf "PRC-M279: externalSecret.serviceKeys has no entry for service %q; list the secret keys it needs (or [] for none)" .Values.service.name) -}}
{{- end -}}
{{- toJson (index $keys .Values.service.name | default list) -}}
{{- else -}}
[]
{{- end -}}
{{- end -}}

{{/* PRC-M279: "true" when an ExternalSecret is rendered for this workload. */}}
{{- define "proctira-service.externalSecretRendered" -}}
{{- if .Values.externalSecret.enabled -}}
{{- $keys := include "proctira-service.externalSecretKeys" . | fromJsonArray -}}
{{- if or .Values.externalSecret.dataFrom .Values.externalSecret.data $keys -}}true{{- end -}}
{{- end -}}
{{- end -}}

{{/* Container image: repository@digest when image.digest is set, else repository:tag. */}}
{{- define "proctira-service.image" -}}
{{- if .Values.image.digest -}}
{{- if not (regexMatch "^sha256:[a-f0-9]{64}$" .Values.image.digest) -}}
{{- fail (printf "image.digest must be sha256:<64 hex>, got %q" .Values.image.digest) -}}
{{- end -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository .Values.image.tag -}}
{{- end -}}
{{- end -}}

{{/*
Graceful drain: the preStop sleep must fit inside the termination grace period
with at least 20s left for the app's own SIGTERM shutdown.
*/}}
{{- define "proctira-service.validateLifecycle" -}}
{{- $sleep := int .Values.preStopSleepSeconds -}}
{{- if lt $sleep 0 -}}
{{- fail "preStopSleepSeconds must be >= 0" -}}
{{- end -}}
{{- if and (gt $sleep 0) (lt (int .Values.terminationGracePeriodSeconds) (add $sleep 20)) -}}
{{- fail (printf "terminationGracePeriodSeconds (%d) must be >= preStopSleepSeconds + 20 (%d)" (int .Values.terminationGracePeriodSeconds) (add $sleep 20)) -}}
{{- end -}}
{{- end -}}
