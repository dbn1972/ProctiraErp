#!/usr/bin/env bash
# Leg "certificate expiry": the T7 ingress host api.prt1217-t07.test gets a leaf certificate
# that expires a few minutes after issue (same lane CA, same SAN), then expires for real.
# The blackbox job (a T7 addition; the repo has none) shows the signal. The repo has no
# certificate-expiry or TLS-probe rule, so no alert is expected: that is the finding.
# Usage: leg-cert.sh inject <minutes> | check | recover
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
SECRET=prt1217-t07-tls-api-gateway
HOST=api.prt1217-t07.test
CA_DIR="${T}/t02-prodlike-install/secrets/tls" # lane CA (read only; signs every prt1217 leaf)
q() { curl -sG "$PROM/api/v1/query" --data-urlencode "query=$1" | jq -c '[.data.result[] | {m: .metric.instance, v: .value[1]}]'; }
case "${1:?inject|check|recover}" in
  inject)
    mins="${2:?minutes}"
    if [[ ! -f "${LS}/tls-api-gateway.orig.json" ]]; then
      (umask 077 && kt get secret "$SECRET" -o json >"${LS}/tls-api-gateway.orig.json")
    fi
    umask 077
    na="$(date -u -d "+${mins} minutes" +%Y%m%d%H%M%SZ)"
    openssl req -newkey rsa:2048 -nodes -subj "/CN=ingress-api-shortlived" -keyout "${LS}/short.key" -out "${LS}/short.csr" 2>/dev/null
    printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\n' "$HOST" >"${LS}/short.ext"
    openssl x509 -req -in "${LS}/short.csr" -CA "${CA_DIR}/ca.crt" -CAkey "${CA_DIR}/ca.key" -CAserial "${LS}/short.srl" -CAcreateserial \
      -not_after "$na" -extfile "${LS}/short.ext" -out "${LS}/short.crt" 2>/dev/null
    openssl x509 -in "${LS}/short.crt" -noout -subject -startdate -enddate >"${EV}/cert-short.txt"
    mark cert inject "\"notAfter\":\"$(openssl x509 -in "${LS}/short.crt" -noout -enddate | cut -d= -f2)\""
    kt create secret tls "$SECRET" --cert="${LS}/short.crt" --key="${LS}/short.key" --dry-run=client -o yaml | k apply -f -
    ;;
  check)
    {
      printf '%s served: ' "$(utc)"
      echo | timeout 10 openssl s_client -connect 127.0.0.1:36304 -servername "$HOST" 2>/dev/null | openssl x509 -noout -subject -enddate 2>&1 | tr '\n' ' '
      printf '| curl(lane CA): '
      curl -s -o /dev/null -w '%{http_code}' --cacert "${S}/tls/ca.crt" --resolve "${HOST}:36304:127.0.0.1" "https://${HOST}:36304/health/live" 2>&1 || printf ' rc=%s' "$?"
      printf ' | probe_success=%s' "$(q 'probe_success{job="blackbox-ingress-tls"}')"
      printf ' | expiry_s=%s' "$(q 'probe_ssl_earliest_cert_expiry{job="blackbox-ingress-tls"} - time()')"
      printf ' | alerts=%s\n' "$(curl -s "$PROM/api/v1/alerts" | jq -c '[.data.alerts[] | {a: .labels.alertname, s: .state}]')"
    } >>"${EV}/cert-check.txt"
    tail -n 1 "${EV}/cert-check.txt"
    ;;
  recover)
    jq 'del(.metadata.resourceVersion, .metadata.uid, .metadata.creationTimestamp, .metadata.managedFields, .metadata.annotations["kubectl.kubernetes.io/last-applied-configuration"])' \
      "${LS}/tls-api-gateway.orig.json" | k apply -f -
    mark cert recover
    rm -f "${LS}/short.key" "${LS}/short.csr"
    ;;
esac
