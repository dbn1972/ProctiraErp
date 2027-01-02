# T7 observability: failure injection evidence (prod-readiness 2026-12-17)

Lane T7 of the prod-readiness test program (workflow `wf_651283c316c797a3`). It injected the failures that each
critical alert should catch: DB down, queue backlog, 5xx spike, certificate expiry and backup failure. All of them ran
on a scratch kind cluster (namespaces `prt1217-t07*`). The receiver was a local Alertmanager webhook sink.

- `results.md`: the RUN step (2026-12-29 21:30-22:45 UTC, base `18d5c55a9`) and, under "CODE pass 1", the fix
  re-run of the two failing legs against this PR (#938).
- `defects.md`: PRT-T07-1 … -6 and their status after CODE pass 1. `owner-items.md`: PRT-T07-O1 … O7.
- `fix/`: failing-first runs (tests before the source change) and the fixed-tree checks for #938 and #939.
- `evidence/`: the RUN step's raw evidence, minus the large traffic and poll logs. `evidence/fix/` holds the re-run:
  timeline, 5 s poll, sink contents, runbook transcripts and config checks.
- `tooling/`: the lane scripts. `fix-rerun.sh` loads the PR files into the lane monitoring stack.
  `am-template-check.mjs` renders the Alertmanager templates with amtool. Paths point at the lane task folder, and
  the scripts refuse any object outside `prt1217-t07*`.

The evidence contains no secret values. The lane secrets were scanned against every copied file, with 0 matches.
The PagerDuty key in `tooling/alertmanager.t07*.yml` is a placeholder pointed at the sink. Raw evidence and secrets
stay in the lane task folder and are deleted at teardown.

Changes made to the copies in this folder so that the repository's required CI gates pass:

- Redaction: in `evidence/sink-all.json` (12 entries) and `evidence/fix/sink-final.json` (20 entries), each
  PagerDuty `dedup_key` value is replaced with `<redacted: Alertmanager group-key hash>`. The values were Alertmanager
  group-key hashes, not credentials, but gitleaks reports them as `generic-api-key`. The task-folder originals are
  unchanged. No other field was changed.
- `tooling/publish.mjs`, which publishes the queue-backlog envelopes to the lane's RabbitMQ management API, is kept
  only in the lane task folder (`t07-observability/tooling/`). `tooling/leg-queue.sh` already calls it from there.
- `evidence/queue-before.json` is now `evidence/queue-before.txt`, because it holds two JSON documents (the queue
  arguments, then the bindings) and is not one valid JSON file. Its content is unchanged.
- The Markdown, script, YAML and JSON files were reformatted with Prettier. Only whitespace and layout changed.
