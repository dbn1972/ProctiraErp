# t02 — cross-tenant / IDOR fuzzing

Replaces every id in an endpoint's path, query and body with ids from another
tenant and with random / guessable ids, and asserts a clean refusal with **no
victim data and no state change**. Covers list filters and export/report routes
too. Full-inventory live sweep (the in-process cross-tenant specs elsewhere are
per-module); this one drives the running gateway.

## What it does

Harness (`tools/aitest/src/tracks/t02-cross-tenant-idor/`):

- `schema-sample.ts` — turns a TypeBox/JSON-Schema request schema into a minimal
  valid sample with id slots marked as placeholders.
- `body-hints.ts` + `gen-body-hints.ts` + `schema-text.ts` — the generator
  scans `validate(<Schema>, request.body|query)` next to each route
  registration in `packages/backend/*/src` and `apps/api-gateway/src`, loads the
  schema, and records the route's id fields and a sample body/query into the
  committed `body-hints.json`. Registrations use a `${prefix}` variable, so a
  hint is matched to an inventory route by shape + module token.
- `fixture-tables.ts` — maps an id field name to candidate fixture tables.
- `targets.ts` — builds the attack cases: for each id position, four id kinds
  (`foreign` = a victim-owned id, `random-uuid`, `sequential`, `nil-uuid`).
  Non-attacked ids are filled with the attacker's own ids so the request reaches
  the id-handling code; mutating routes get an attacker-filled body.
- `leak-index.ts` + `leak-detector.ts` — the oracle. A response leaks when it
  carries a record whose `tenantId` is the victim, a victim composite name /
  email, or the victim slug. (Reuses `assertNoForeignTenant` from
  `@proctira/tenant-isolation-tests/helpers`.)
- `expect.ts` — per-case verdict: refusal (401/403/404, or 400 for a malformed
  id) with no leak and no state change passes; a leak, a victim-tenant snapshot
  change, or a 500/501 fails. 502/503/504 (unavailable proxy upstream on this
  profile) and body-less 5xx on POST/PUT/PATCH are skipped as inconclusive.
  A 2xx with a non-empty body for a foreign or guessed **path** id passes but
  is flagged `unexpected-2xx` in `triage.csv` (see Oracle scope).
- `harness.ts` + `idor.aitest.ts` — the live suite: the id sweep (both
  directions A↔S), list-filter probes, export/report routes, and tenant
  header/host tampering. State change is checked with one victim+attacker
  snapshot around the mutating phase, localised per route batch only when a
  diff appears. A victim diff fails the route's cases (`#state`) and is a
  finding. An attacker diff is recorded in `triage.csv` as
  `attacker-state-change` (the attacker may change its own data, but an
  attacker row that now references a victim row needs a person to judge). A
  phase diff that no single batch reproduces is recorded as
  `unlocalised-state-change`.

### Oracle scope (known limitation)

The leak oracle keys on three victim markers: a record stamped with the victim
`tenantId`, a victim composite name / email, and the victim slug. It does not
look for bare victim row ids. A body that carries victim values (amounts, marks,
attendance) without any of these markers is **not** detected as a leak; whether
every response DTO keeps `tenantId` has not been checked route by route.

To keep that gap visible, every 2xx with a non-empty body for a foreign or
guessed path id is written to `triage.csv` (`unexpected-2xx`, with the first
300 bytes of the body) and counted in results.md coverage. These cases pass,
because some routes legitimately answer any id with a computed default (for
example attendance config, an empty DSAR audit log, library clearance), and
nothing in the response tells that apart from a marker-less leak. Read
`triage.csv` after each run; a confirmed leak becomes a finding.

State snapshots cover the tables that held rows for each tenant when the leak
index was built; a write into a table that was empty for that tenant is not
seen.

## Run it

```bash
~/bin/server-guard.sh
pnpm --filter @proctira/aitest aitest run t02-cross-tenant-idor --unit t02-cross-tenant-idor        # weekly full
pnpm --filter @proctira/aitest aitest run t02-cross-tenant-idor-quick --unit t02-cross-tenant-idor  # nightly quick (GET path ids)
```

Regenerate the body hints after a route/schema change:

```bash
pnpm --filter @proctira/aitest exec tsx src/tracks/t02-cross-tenant-idor/gen-body-hints.ts
```

Unit tests (PR CI): `pnpm --filter @proctira/aitest test -- src/tracks/t02-cross-tenant-idor`.

## Cadence

- `t02-cross-tenant-idor-quick` — nightly. GET routes with path ids only, one
  direction (`AITEST_T02_SCOPE=get-path`); read-only, ~a few minutes.
- `t02-cross-tenant-idor` — weekly. Full sweep (path/query/body, both
  directions, lists, exports, header tampering), ~5–7 minutes on `core`.

Both run from `.github/workflows/aitest-scheduled.yml`.

## Outputs

`results.md` / `results.json` (counts and coverage), `findings.csv` (failing
cases), `triage.csv` (`unexpected-2xx`, `attacker-state-change`,
`unlocalised-state-change` rows for a person to read). The scheduled workflow
uploads all four.

## Pending fixes and patches

`pending-fixes.json` lists the case ids whose correct-behaviour assertion
currently fails, mapped to a finding id; a pending case is reported
`pending-fix`, not `fail`, so the committed suite asserts only correct
behaviour. `P/t02-cross-tenant-idor/patches/<finding id>.patch` removes the
entry; the restore step applies it once the fix merges, re-asserting the fix.
