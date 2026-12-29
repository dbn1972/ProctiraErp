# T4 disaster recovery: PRT-T04-3 node-loss evidence

Lane evidence for the Helm fix on this branch (workflow wf_651283c316c797a3). The rest of
the T4 lane evidence (results, defects, owner items, PITR and offsite restore) rides on the
PITR PR `fix/prt1217-t04-pitr` under the same folder.

RUN (2026-12-29, gateway release, 3 replicas): after the node running one replica stopped,
the replacement was Ready 363.3 s later (run 1: 371.9 s), against a 360 s target, because
the pods carried only the Kubernetes default 300 s `unreachable`/`not-ready` tolerations.

| File                                         | Content                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `fix/failing-first-node-tolerations.txt`     | `helm-template-check.sh` with the new assertion and the old values: exit 1                              |
| `fix/p4b.json`                               | Re-run: fixed 30 s tolerations → replacement Ready 88.6 s; default (control) → 358.7 s; NotReady 46.8 s |
| `fix/p4b-timeline.jsonl`                     | 1 s samples of node Ready and pod placement after the stop                                              |
| `fix/p4b-rendered-tolerations.json`          | The tolerations `helm template` renders from `values-production.yaml` on this branch                    |
| `fix/p4b-pods-*.txt`, `fix/p4b-teardown.log` | Pods before/after; teardown (node deleted, namespace gone, 4 nodes Ready)                               |
| `tooling/p4b-tolerations.sh`                 | The re-run script (temporary lane-only node `prt1217-worker4`, decisions PRT-C06 / PRT-T04-D12)         |

The re-run used two 1-replica `pause` Deployments, not the gateway: the render check proves
the gateway pod spec, the run proves the eviction timing. A gateway replacement adds its own
start time (about 15 s in RUN).
