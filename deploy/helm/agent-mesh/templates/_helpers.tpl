{{- define "agent-mesh.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent-mesh.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "agent-mesh.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent-mesh.labels" -}}
helm.sh/chart: {{ include "agent-mesh.chart" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: agent-mesh
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- with .Values.commonLabels }}
{{ toYaml . }}
{{- end }}
{{- end -}}

{{- define "agent-mesh.selectorLabels" -}}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/name: {{ include "agent-mesh.name" . }}
{{- end -}}

{{- define "agent-mesh.serverServiceName" -}}
{{- printf "%s-server" (include "agent-mesh.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent-mesh.webServiceName" -}}
{{- printf "%s-web" (include "agent-mesh.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent-mesh.runnerName" -}}
{{- printf "%s-runner" (include "agent-mesh.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent-mesh.runnerServiceAccountName" -}}
{{- printf "%s-runner" (include "agent-mesh.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent-mesh.serverServiceAccountName" -}}
{{- printf "%s-server" (include "agent-mesh.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent-mesh.ephemeralDbClusterName" -}}
{{- .Values.ephemeralDb.clusterName | default (printf "%s-ephemeral-pg" (include "agent-mesh.fullname" .)) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "agent-mesh.ephemeralDbLanExternalDnsHost" -}}
{{- $host := "" -}}
{{- if and .Values.ephemeralDb .Values.ephemeralDb.lan .Values.ephemeralDb.lan.annotations -}}
{{- if hasKey .Values.ephemeralDb.lan.annotations "external-dns.alpha.kubernetes.io/hostname" -}}
{{- $raw := toString (index .Values.ephemeralDb.lan.annotations "external-dns.alpha.kubernetes.io/hostname") -}}
{{- range (splitList "," $raw) -}}
{{- $candidate := trim . -}}
{{- if and (not $host) $candidate -}}
{{- $host = $candidate -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- $host -}}
{{- end -}}

{{- define "agent-mesh.ephemeralDbUsesLanDiscovery" -}}
{{- $svcType := "LoadBalancer" -}}
{{- if and .Values.ephemeralDb .Values.ephemeralDb.lan .Values.ephemeralDb.lan.serviceType -}}
{{- $svcType = .Values.ephemeralDb.lan.serviceType -}}
{{- end -}}
{{- $staticLanHost := "" -}}
{{- if and .Values.server .Values.server.config .Values.server.config.ephemeralDb .Values.server.config.ephemeralDb.lanHost -}}
{{- $staticLanHost = trim (toString .Values.server.config.ephemeralDb.lanHost) -}}
{{- end -}}
{{- $extDnsHost := include "agent-mesh.ephemeralDbLanExternalDnsHost" . -}}
{{- if and .Values.ephemeralDb .Values.ephemeralDb.enabled .Values.ephemeralDb.lan .Values.ephemeralDb.lan.enabled (eq $svcType "LoadBalancer") (not $staticLanHost) (not $extDnsHost) -}}
true
{{- end -}}
{{- end -}}

{{- define "agent-mesh.ephemeralDbUsesCnpgSecret" -}}
{{- if and .Values.ephemeralDb .Values.ephemeralDb.enabled (not .Values.ephemeralDb.secretName) -}}
true
{{- end -}}
{{- end -}}

{{- define "agent-mesh.secretName" -}}
{{- .Values.secrets.existingSecret | default "agent-mesh-secrets" -}}
{{- end -}}

{{- define "agent-mesh.runnerPvcName" -}}
{{- if .Values.runner.storage.existingClaim -}}
{{- .Values.runner.storage.existingClaim -}}
{{- else -}}
{{- printf "%s-runner-workspaces" (include "agent-mesh.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "agent-mesh.webCsp" -}}
{{- $frameSources := list "'self'" -}}
{{- $issuer := "" -}}
{{- if and .Values.server .Values.server.config .Values.server.config.oidc .Values.server.config.oidc.issuer -}}
{{- $issuer = trim .Values.server.config.oidc.issuer -}}
{{- end -}}
{{- if $issuer -}}
{{- $parsed := urlParse $issuer -}}
{{- if and $parsed.scheme $parsed.host -}}
{{- $origin := printf "%s://%s" $parsed.scheme $parsed.host -}}
{{- if not (has $origin $frameSources) -}}
{{- $frameSources = append $frameSources $origin -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- if and .Values.web .Values.web.csp .Values.web.csp.extraFrameSrc -}}
{{- range .Values.web.csp.extraFrameSrc -}}
{{- $src := trim (toString .) -}}
{{- if and $src (not (has $src $frameSources)) -}}
{{- $frameSources = append $frameSources $src -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- printf "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' https: wss:; frame-src %s; frame-ancestors 'self'; base-uri 'self'; form-action 'self';" (join " " $frameSources) -}}
{{- end -}}
