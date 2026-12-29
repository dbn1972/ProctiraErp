#!/usr/bin/env bash
# PRT-C06 node-loss leg: T4 DR workloads that prefer the lane-only node prt1217-worker4.
#   - prt1217-t04-standby (StatefulSet, 1 pod): streaming hot standby of t04-postgres
#     (the compose primary, outside the cluster). Data on an emptyDir; an init container
#     seeds it with pg_basebackup -R when empty, so a replacement pod on any worker
#     rebuilds itself from the primary.
#   - prt1217-t04-gw-w4 (Deployment, 1 replica): the N gateway with the Helm release's
#     pod template unchanged (same image, envFrom Secret, probes, labels), so the
#     release's NodePort Service and PDB select it as a 4th serving replica.
# Placement: toleration for prt-t04 + PREFERRED node affinity prt-lane=t04 (weight 100).
# A hard nodeSelector would pin each replacement to the lost node (Pending), so
# rescheduling onto the other workers could not be measured.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
set -a
# shellcheck disable=SC1091
source "$SECRETS/urls.env"
set +a
umask 077
[[ -f "$SECRETS/repl.env" ]] || printf 'REPL_PASSWORD=%s\n' "$(openssl rand -hex 24)" >"$SECRETS/repl.env"
REPL_PASSWORD="$(secret repl.env REPL_PASSWORD)"
# Replication role + pg_hba entry on the lane primary (lane-owned container).
assert_container prt1217-t04-postgres
psql "$BOOTSTRAP_DATABASE_URL" -v ON_ERROR_STOP=1 -q -v pw="$REPL_PASSWORD" >/dev/null <<'SQL'
SELECT format('CREATE ROLE prt_t04_repl LOGIN REPLICATION PASSWORD %L', :'pw')
  WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'prt_t04_repl') \gexec
SELECT format('ALTER ROLE prt_t04_repl PASSWORD %L', :'pw') \gexec
SQL
docker exec prt1217-t04-postgres sh -c 'grep -q prt_t04_repl "$PGDATA/pg_hba.conf" || printf "host replication prt_t04_repl 172.28.17.0/24 scram-sha-256\nhost replication prt_t04_repl 10.244.0.0/16 scram-sha-256\n" >> "$PGDATA/pg_hba.conf"'
psql "$BOOTSTRAP_DATABASE_URL" -At -c 'SELECT pg_reload_conf()' >/dev/null
t4_kns create secret generic prt1217-t04-repl --from-literal=conninfo="host=t04-postgres port=5432 user=prt_t04_repl password=${REPL_PASSWORD}" \
  --dry-run=client -o yaml | t4_kns apply -f - >/dev/null

PLACEMENT='
      tolerations:
        - { key: prt-t04, operator: Exists }
      affinity:
        nodeAffinity:
          preferredDuringSchedulingIgnoredDuringExecution:
            - weight: 100
              preference:
                matchExpressions: [{ key: prt-lane, operator: In, values: [t04] }]'
t4_kns apply -f - <<YAML
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: prt1217-t04-standby, labels: { prt-lane: t04 } }
spec:
  serviceName: prt1217-t04-standby
  replicas: 1
  selector: { matchLabels: { app: prt1217-t04-standby } }
  template:
    metadata: { labels: { app: prt1217-t04-standby, prt-lane: t04 } }
    spec:
      terminationGracePeriodSeconds: 10
      securityContext: { runAsUser: 70, runAsGroup: 70, fsGroup: 70 }
${PLACEMENT}
      initContainers:
        - name: seed
          image: postgis/postgis:16-3.4-alpine
          imagePullPolicy: Never
          env:
            - { name: PGDATA, value: /data/pgdata }
            - name: CONNINFO
              valueFrom: { secretKeyRef: { name: prt1217-t04-repl, key: conninfo } }
          command: ['sh', '-c']
          args:
            - |
              set -eu
              if [ -f "\$PGDATA/PG_VERSION" ]; then echo "seed: data present"; exit 0; fi
              s=\$(date +%s)
              pg_basebackup -d "\$CONNINFO" -D "\$PGDATA" -X stream -R -c fast
              chmod 0700 "\$PGDATA"
              echo "seed: pg_basebackup done in \$((\$(date +%s) - s)) s at \$(date -u +%FT%TZ)"
          volumeMounts: [{ name: data, mountPath: /data }]
          resources: { requests: { cpu: 20m, memory: 64Mi }, limits: { memory: 256Mi } }
      containers:
        - name: postgres
          image: postgis/postgis:16-3.4-alpine
          imagePullPolicy: Never
          env: [{ name: PGDATA, value: /data/pgdata }]
          command: ['postgres', '-c', 'hot_standby=on', '-c', 'shared_buffers=32MB', '-c', 'max_connections=100',
                    '-c', 'archive_mode=off', '-c', 'listen_addresses=127.0.0.1']
          readinessProbe:
            exec: { command: ['pg_isready', '-h', '127.0.0.1', '-U', 'postgres'] }
            periodSeconds: 2
          volumeMounts: [{ name: data, mountPath: /data }]
          resources: { requests: { cpu: 20m, memory: 128Mi }, limits: { memory: 384Mi } }
      volumes:
        - name: data
          emptyDir: { sizeLimit: 3Gi }
YAML
# 4th gateway replica: the release's live pod template, placement added.
t4_kns get deploy proctira-api-gateway -o json | node -e '
const d = JSON.parse(require("fs").readFileSync(0, "utf8"));
const t = d.spec.template;
t.metadata.labels["prt-t04-copy"] = "w4";
t.spec.tolerations = [...(t.spec.tolerations || []), { key: "prt-t04", operator: "Exists" }];
t.spec.affinity = { nodeAffinity: { preferredDuringSchedulingIgnoredDuringExecution: [
  { weight: 100, preference: { matchExpressions: [{ key: "prt-lane", operator: "In", values: ["t04"] }] } }] } };
delete t.spec.topologySpreadConstraints;
const out = { apiVersion: "apps/v1", kind: "Deployment",
  metadata: { name: "prt1217-t04-gw-w4", namespace: d.metadata.namespace, labels: { "prt-lane": "t04" } },
  spec: { replicas: 1, selector: { matchLabels: { ...d.spec.selector.matchLabels, "prt-t04-copy": "w4" } },
    strategy: d.spec.strategy, template: t } };
process.stdout.write(JSON.stringify(out));' | t4_kns apply -f -
t4_kns rollout status deploy/prt1217-t04-gw-w4 --timeout=600s
t4_kns rollout status statefulset/prt1217-t04-standby --timeout=1200s
t4_kns get pods -o wide
