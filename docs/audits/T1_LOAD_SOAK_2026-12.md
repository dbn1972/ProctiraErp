# T1 load and soak: results and fixes (prod-readiness program, 2026-12-29 to 2027-01-02)

This is a point-in-time record, taken on a scratch kind cluster on one host. The numbers show bottlenecks and behaviour. They are not production capacity.

## Set-up

- **Load model (assumption PRT-A02): a results morning on a fee-deadline day.** 50 tenants, 50,000 students, 50,000 guardians and 3,000 staff. 1x is 125 RPS at the gateway:
  - 16.7 guardian sessions/s, each a login or refresh followed by 6 portal reads;
  - 0.55 bulk class-attendance writes/s plus 3 roster reads/s;
  - 0.4 counter payments/s plus 3 fee reads/s;
  - a report-card wave of 50 tenants × 1,000 cards.
- **Script:** `tools/load-test/k6-peaks.js` (k6 1.4.2). It uses the same checks as `tools/load-test/k6-script.js`: reads must return 200, bulk attendance must persist every record, and a foreign tenant's ids must be denied.
- **Lane hardware:** 3 gateway pods (1 CPU limit each) on kind workers capped at 0.5 CPU. Postgres was capped at 0.45 CPU and Keycloak at 0.4 CPU.
- **Targets (from `docs/observability/SLO_CRITICAL_JOURNEYS.md` and the k6 thresholds):**
  - p95 latency: login ≤ 1 s, attendance write ≤ 1 s, fee payment ≤ 2 s, report-card read ≤ 3 s, other reads ≤ 500 ms;
  - errors ≤ 0.1 % at 1x and ≤ 1 % at 2x;
  - 0 cross-tenant leaks.

## Verdicts on the wave-2 base (18d5c55a9)

| Criterion    | Result                                                                                                                                                                                                                              |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1x soak, 8 h | **PARTIAL.** The lane saturates at about 50-59 RPS (Postgres CPU cap), so the soak ran at 0.3x (38 RPS) for 7 h 38 min. It had 0 errors in 1.03 M requests and 0 leaks, but the attendance-write p95 was over 1 s in 9 of 15 chunks |
| 2x           | **PARTIAL.** Capacity-bound on scratch hardware: DB and node CPU caps. There were no 5xx and no lock or pool defects at the ramp rates                                                                                              |
| 3x           | **PARTIAL.** There was no crash-loop and no data loss. Latency recovered within about 2 min at 0.3x; 1x itself is above lane capacity                                                                                               |
| No leak      | **PASS.** Gateway working set grew 0.7-1.1 %/h over the soak and was flat when idle. App connections stayed flat, and there were 0 pool timeouts in the soak                                                                        |
| Queues drain | **FAIL before the fixes.** A 5-tenant report-card wave dead-lettered 55 cards, left 2 jobs stuck in `processing`, and took the platform down for 0.3x users                                                                         |

## Defects and fixes

| Defect                                                                                                            | Fix                                                                                           |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| PRT-T01-1 (High) report-card directory cast uuid columns to text, so each card scanned the whole `students` table | Compare typed uuids                                                                           |
| PRT-T01-2 staff invoice list with `page`/`pageSize` loaded every invoice of the tenant                            | LIMIT/OFFSET and a count query in SQL                                                         |
| PRT-T01-3 bulk attendance ran a lookup transaction and a write transaction per student                            | One read, then one transaction; on any failure the batch falls back to a savepoint per record |
| PRT-T01-4 bulk report-card enqueue did one INSERT and one broker confirm per student                              | Batch INSERT, then overlapping confirms                                                       |
| PRT-T01-5 the in-process report-card consumer could hold the whole pg pool                                        | `REPORT_CARD_WORKER_PREFETCH` (default 2, capped at half of `PG_POOL_MAX`)                    |
| PRT-T01-6 jobs stuck in `processing` were never reclaimed                                                         | Stale-job sweep (`REPORT_CARD_STALE_SWEEP_MS`)                                                |

## Targeted re-run with the fixes (same lane, same 0.3x load)

| Leg                                                                 | Before                                                                                                               | After                                                                                                                                                                                                                 |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 10 min at 0.3x: `/fees/invoices?page` (server-side p50 / p95)       | 136 / 390 ms                                                                                                         | 19 / 265 ms                                                                                                                                                                                                           |
| 10 min at 0.3x: bulk attendance (server-side p50 / p95; client p95) | 619 / 2,081 ms; client p95 over 1 s                                                                                  | 196 / 563 ms; client p95 619 ms. Every k6 threshold met                                                                                                                                                               |
| Report-card wave, 5 tenants × 1,000 cards on 0.3x                   | 7/7 enqueue calls 504 at 60 s; 2,474 of 5,000 jobs created; 55 failed; 65 % of k6 requests failed; 928 pool timeouts | Enqueue p95 3.2 s; 5,000 of 5,000 created and completed within 31 s of the last enqueue (per-tenant completion p95 28-50 s); 0 failed; DLQ unchanged; 0 errors in 91,898 requests; 0 5xx; 0 pool timeouts; 0 restarts |
| 2 jobs stuck in `processing` since 2026-12-30                       | stuck for 68 h                                                                                                       | re-dispatched by the first new pod's start-up sweep and completed 5 s later                                                                                                                                           |

While the report-card wave was running, attendance-write p95 rose to 4.4 s on the 0.45-CPU Postgres (image without the attendance fast path). That is DB capacity. Production sizing is an owner item: run the same script on owner hardware with managed Postgres.
