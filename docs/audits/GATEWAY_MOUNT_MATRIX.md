# Gateway mount matrix (G-003)

**Date (UTC):** 2026-09-12  
**Source of truth (runtime):** `apps/api-gateway/src/domain-plugins.ts` → `DOMAIN_REGISTRAR_NAMES`  
**Source of truth (audit rows):** `apps/api-gateway/src/mount-matrix.ts`  
**Unit test:** `apps/api-gateway/src/gateway-mount-matrix.test.ts`  
**Executable composition (W1-ARCH-06):** `apps/api-gateway/src/arch06-mount-composition.test.ts` — boots the gateway and asserts mounted prefixes + in-process persistence (see `docs/audits/ARCH_W1_ARCH_06_MOUNT.md`).

Documents which `packages/backend/*` plugins are live on the api-gateway under `/api/v1`, how they persist, and whether fine-grained RBAC (`rbacPlugin`) is wired.

Table columns: | Package | Mounted? | Prefix(es) | Persistence | RBAC wired? | Notes |

**RBAC note:** `rbacPlugin` is registered in `apps/api-gateway` (G-101). Every mounted `/api/v1` prefix in `PATH_RESOURCE_MAP` is gated by the global `onRequest` evaluator (reads + mutations; G-702 default-deny for unmapped segments). G-105 records audit rows; G-106 suspends mutating access for suspended tenants. Matrix `rbacWired: true` means that path gate applies (honest with `app.ts`).

**Auth note:** `@proctira/backend-auth` is mounted in `app.ts`, not via `DOMAIN_REGISTRARS`.

**Audit / billing / tenant:** Mounted in `app.ts` (G-105/G-106) — audit at `/audit-logs`, billing at `/billing`, tenant lifecycle at `/tenant-lifecycle` (platform-admin UI still owns `/tenants` and stub `/audit`).

## Mounted

| Package | Mounted? | Prefix(es) | Persistence | RBAC wired? | Notes |
| ----------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `backend/student` | Yes | `/students`, `/enrollments`, `/transfers` | Prisma + RLS (else in-memory); raw pg `035` | Yes | JWT only (G-101). G-701 enrollments/import. `GET /transfers/:id` is tenant-scoped. G-914 student 360 routes on `035` (no new prefix). |
| `backend/institution` | Yes | `/institutions`, `/areas`, `/academic-periods`, `/grades`, `/classes`, `/subjects`, `/institution-subjects`, `/infrastructure` (G-901) | Prisma + RLS (else in-memory); infrastructure raw-pg `027` + RLS (else tenant-partitioned in-memory) | Yes | G-901 academics via `institutionPlugin`. `GET /areas/tree` requires `institution:read`. In-memory area client without `DATABASE_URL`. |
| `backend/staff` | Yes | `/staff` | Prisma + RLS (else in-memory); HR ops raw-pg `043` | Yes | Profiles + assignments + G-918 contracts / qualifications / attendance / CSV import / payroll extract. |
| `backend/attendance` | Yes | `/attendance` | Prisma + RLS (else in-memory); ops tables raw-pg `042` | Yes | G-919: `/regularisation`, `/leave-requests`, `/devices`, `/ingest`; EARLY_DEPARTURE present-partial 0.5. Self-contained request/approve (not WorkflowService). |
| `backend/examination` | Yes | `/examinations` | Prisma + RLS (else in-memory); raw pg `036` | Yes | Exams + results + documents + G-908 ops (invigilators with tenant-wide clash check, persisted seating, double entry, re-eval) on `036`. | Domain RBAC (`examination-access`); gateway rbacPlugin not mounted. |
| `backend/assessment` | Yes | `/assessments`, `/grading-schemes`, `/assessment-items`, `/outcomes`, `/results`, `/report-cards` | Prisma + RLS (else in-memory); report-cards raw pg `024` when `DATABASE_URL` (else in-memory) | Yes | G-210 report-card routes via `createReportCard*Repository()` (PG when DB set). Durable HTML also via `/gradebook/report-cards`. |
| `backend/timetable` | Yes | `/timetable` | Raw pg `003`/`041` (else in-memory) | Yes | G-917: `/generation-jobs` (sync greedy+repair) + `/teacher-absences`. No Prisma on this path. |
| `backend/gradebook` | Yes | `/gradebook` | Raw pg `003`/`004`/`032` (else in-memory) | Yes | |
| `backend/curriculum` | Yes | `/curriculum` | Raw pg `033` (else in-memory) | Yes | G-923 syllabus units, lesson plans, outcomes, coverage %. |
| `backend/lms` | Yes | `/lms` | Raw pg `026`/`038` (else in-memory) | Yes | G-801/G-802: board/school-scoped assignments · homework · quizzes · Spiral PAL. G-915: question bank, rubrics, uploads, discussions, content, class analytics. |
| `backend/scholarship` | Yes | `/scholarships` | Raw pg `016` (else in-memory + demo seed) | Yes | G-204. |
| `backend/health` | Yes | `/health` | Mixed (pg counselling/PHI/special-needs/nurse-incidents when DATABASE_URL) | Yes | Also mounts `healthUiPlugin` (G-203). Wave 10B: allergies/vaccinations UI, PHI access log, nurse incidents on `046`. |
| `backend/notification` | Yes | `/notifications` | Mixed (PG deliveries when DATABASE_URL; prefs/devices pg) | Yes | G-207; providers sandbox/WAIVED. |
| `backend/transport` | Yes | `/transport` | Raw pg `006`+`045` (else in-memory) | Yes | G-920 stops/GPS ingest/live SVG map/attendance/alerts/fee link via FeesService. G-602 sandbox GPS stub still mounted. No MapLibre. Anonymous device ingest deferred (RLS tenant GUC). |
| `backend/communication` | Yes | `/communication` | Raw pg `007`+`044` (else in-memory) | Yes | G-604 sandbox delivery + G-922 circulars/ack + WhatsApp sandbox adapter + delivery log. Live Twilio/SES/WhatsApp residual. |
| `backend/hostel` | Yes | `/hostel` | Raw pg `008`/`040` (else in-memory) | Yes | G-921 mess, gate pass, fee-on-allocation → FeesService, night roll. |
| `backend/library` | Yes | `/library` | Raw pg `009`/`039` (else in-memory) | Yes | G-603/G-916 fines → fees ledger; ISBN/holds/barcode/OPAC. |
| `backend/parent-portal` | Yes | `/parent-portal`, `/student-portal` | Raw pg `010` (else in-memory) | Yes | G-904 academic reads (`/children/:id/{attendance,grades,timetable,homework,calendar,notices}`) + `/student-portal/me/*` self-binding; fee routes delegate to `backend/fees` (G-903). |
| `backend/fees` | Yes | `/fees` | Raw pg `010`/`011`/`031` (else shared in-memory) | Yes | G-201/G-903: structures (class × category × term), instalments, concessions, refunds, dues report/CSV, recon import, overdue reminder feed; sandbox PSP only (G-202 waived). |
| `backend/registration` | Yes | `/registrations`, `/admissions` | Raw pg `014`/`034` (else in-memory) | Yes | G-205/G-717; G-906 enquiry CRM, seat matrix, merit list, offers → auto-enrol on accept. |
| `backend/developer-portal` | Yes | `/developer` | Postgres (keys/accounts/webhooks/deliveries) + memory residual (docs/marketplace) | Yes | W1-ARCH-01 COMPLETE; G-607 AuthZ; fail-closed without DATABASE_URL in prod; live IdP mint residual. |
| `backend/auth` | Yes | `/auth` | In-memory identity/session stores | Yes | Mounted in `app.ts` (not `DOMAIN_REGISTRARS`). |
| `backend/audit` | Yes | `/audit-logs` | Raw pg `022`/`028` (else in-memory) | Yes | Mounted in `app.ts` (G-105); append-only + sha256 hash chain `/chain/verify`, DSAR, runtime retention scheduler (G-913). |
| `backend/billing` | Yes | `/billing` | In-memory | Yes | Mounted in `app.ts` (G-106). |
| `backend/providers` | Yes | `/providers` | In-memory | Yes (`platform`) | Mounted in `app.ts` under `/api/v1` (G-7). Capability discovery + sandbox PSP/SMS/email/push. **Identity IdP = Keycloak** (ADR-001); sandbox IdP mint is CI-only. Live PSP/Twilio/FCM still secret-gated. |
| `backend/tenant` | Yes | `/tenant-lifecycle`, `/tenant` (G-910), `/scim` (G-924) | Postgres `control_plane_documents` (`022`, RLS) when `DATABASE_URL`; else in-memory | Yes (`tenant` → `user`) | Lifecycle mounted in `app.ts` (G-106); UI stub still owns `/tenants`. Registrar `tenant-admin` (G-910): `/tenant/{roles,permissions,users,settings}` for the web `/admin` console. G-924: SCIM 2.0 `/scim/v2/{Users,Groups}` over the same directory (RBAC `scim` → `user`). |
| `(gateway) insights-ui` | Yes | `/data-warehouse` | Postgres when `DATABASE_URL` (`020`; else in-memory) | Yes | Registrar `insights` (G-209). Catalogue `/reports` owned by `backend/report` (G-909); this plugin keeps GET `/reports/board/:boardId/summary` + DW. |
| `backend/report` | Yes | `/reports` | Raw pg `037` (else in-memory); blobs S3 or local disk | Yes | Registrar `report` (G-909). `reportCataloguePlugin`: real CSV/XLSX/PDF + sha256, cadence schedules, role dashboards. Insights UI still serves board rollup. |
| `(gateway) platform-admin-ui` | Yes | `/tenants`, `/plugins`, `/break-glass`, `/plans`, `/themes`, `/platform`, `/audit` | UI seed / stubs | Yes | Registrar `platform-admin` (G-104). |
| `(gateway) workflow-ui` | Yes | `/workflows` | Engine repositories (db/sql/025 when `DATABASE_URL`; else in-memory) | Yes | Registrar `workflow`. G-924: served by `EngineBackedWorkflowUiStore` — same store as `/workflow-engine`; UI approvals are engine transitions with audit (dual-engine gap closed). |
| `backend/workflow` | Yes | `/workflow-engine` | Postgres when `DATABASE_URL` (`025`; else in-memory) | Yes | Registrar `workflow-engine` (G-715): definitions, instances, transitions + append-only audit, cases. |
| `backend/etl` | Yes | `/pipelines` | Raw pg `046` (else in-memory) | Yes (report) | Wave 10 Option C thin un-park. The `data-warehouse` package was retired (insights owns `/data-warehouse`). |

## Unmounted / PARKED (G-605, G-924, W1-ARCH-05)

Every unmounted package carries a **decision** and rationale. `EXPECTED_PARKED` equals `EXPECTED_UNMOUNTED` equals `PLUGIN_EXPORT_ALLOWLIST` in `mount-matrix.ts`. The matrix test fails when a package exports a Fastify plugin that is neither mounted nor allowlisted (W1-ARCH-05).

| Package                   | Mounted? | Prefix(es)           | Persistence | RBAC wired? | Decision / Notes                                                                                                                   |
| ------------------------- | -------- | -------------------- | ----------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `backend/admin-dashboard` | No       | `/admin/scalability` | n/a         | No          | **PARKED — superseded (G-924)**: platform-admin UI + insights own every dashboard surface. Retire when no importer remains.        |
| `backend/dashboards`      | No       | `/dashboards`        | n/a         | No          | **P0-01 PARKED** — no durable aggregate adapter; role dashboards remain available through `backend/report`.                        |
| `backend/install`         | No       | `/install`           | n/a         | No          | **PARKED — out of gateway scope (G-924)**: install wizard is portal/demo scoped; must never be reachable on a live tenant gateway. |

### W1-ARCH-05 composed capability

| Package           | Mounted? | Prefix(es) | Persistence                                                                                 | RBAC wired? | Notes                                                                                       |
| ----------------- | -------- | ---------- | ------------------------------------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| `backend/privacy` | Yes      | `/privacy` | PostgreSQL when `DATABASE_URL` is set; shared memory only in allowed development/test modes | Yes         | W1-SEC-06: legal-hold, erasure/anonymize jobs, correction+audit, tenant offboard checklist. |

`backend/dashboards` was returned to the PARKED set by P0-01. Its package and isolated tests remain, but the gateway must not compose it until a tenant-scoped durable adapter and production boot evidence exist. `backend/custom-field` (also P0-01) was later retired (see below).

## Retired (topic 15, owner decision 2026-11-21)

Parked packages with no gateway consumer were deleted, so their findings close by deletion. `RETIRED_PACKAGES` in `mount-matrix.ts` lists them. Their prefixes stay in `PARKED_GATEWAY_PREFIXES`, so a `SERVICE_ROUTES` entry cannot proxy them either.

| Package                  | Former prefix(es) | Notes                                                                                                                                                                                                            |
| ------------------------ | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backend/survey`         | `/surveys`        | Was PARKED (G-605). Deleted.                                                                                                                                                                                     |
| `backend/custom-field`   | `/custom-fields`  | Was P0-01 PARKED (memory-only, no durable schema). Deleted.                                                                                                                                                      |
| `backend/data-warehouse` | `/warehouses`     | Was G-924 PARKED (superseded by insights `/data-warehouse`). Deleted.                                                                                                                                            |
| `backend/policy`         | `/policies`       | Was G-924 PARKED (retention runs in the audit `RetentionScheduler`, G-913). Deleted.                                                                                                                             |
| `backend/theme`          | `/themes`         | Was PARKED (G-605). Deleted; platform-admin UI still serves `/themes`. The token schemas and accessibility checks moved to `themes/theme-sdk`.                                                                   |
| `backend/plugin`         | `/plugins`        | Was G-924 PARKED. Deleted with its extension-point registry (PRC-M604); platform-admin UI still serves `/plugins`. The manifest schema and extension-point catalogue moved to `plugins/plugin-sdk/src/platform`. |

## Registrar ↔ package map

| `DOMAIN_REGISTRARS.name` | Package / surface                                          |
| ------------------------ | ---------------------------------------------------------- |
| `student`                | `backend/student`                                          |
| `institution`            | `backend/institution`                                      |
| `tenant-admin`           | `backend/tenant` (G-910)                                   |
| `staff`                  | `backend/staff`                                            |
| `attendance`             | `backend/attendance`                                       |
| `examination`            | `backend/examination`                                      |
| `assessment`             | `backend/assessment`                                       |
| `timetable`              | `backend/timetable`                                        |
| `gradebook`              | `backend/gradebook`                                        |
| `curriculum`             | `backend/curriculum` (G-923)                               |
| `lms`                    | `backend/lms`                                              |
| `scholarship`            | `backend/scholarship`                                      |
| `health`                 | `backend/health` (+ `healthUiPlugin`)                      |
| `insights`               | `(gateway) insights-ui` (board rollup + `/data-warehouse`) |
| `report`                 | `backend/report` (G-909 catalogue)                         |
| `etl`                    | `backend/etl` (Wave 10 Option C `/pipelines`)              |
| `platform-admin`         | `(gateway) platform-admin-ui`                              |
| `workflow`               | `(gateway) workflow-ui` (not `backend/workflow`)           |
| `workflow-engine`        | `backend/workflow` (G-715)                                 |
| `notification`           | `backend/notification`                                     |
| `transport`              | `backend/transport`                                        |
| `communication`          | `backend/communication`                                    |
| `hostel`                 | `backend/hostel`                                           |
| `library`                | `backend/library`                                          |
| `parent-portal`          | `backend/parent-portal`                                    |
| `fees`                   | `backend/fees`                                             |
| `registration`           | `backend/registration`                                     |
| `developer`              | `backend/developer-portal`                                 |
| `privacy`                | `backend/privacy` (W1-ARCH-05 / W1-SEC-06)                 |

## Maintenance

1. Adding a domain to `DOMAIN_REGISTRARS` → add/update a row in `mount-matrix.ts` and this doc; extend `EXPECTED_MOUNTED` / shrink `EXPECTED_UNMOUNTED` as needed.
2. Mounting a previously unmounted package → flip `mounted: true`, set prefixes/persistence, move between curated lists **and** remove from `PLUGIN_EXPORT_ALLOWLIST`.
3. Shipping a new `packages/backend/*` Fastify plugin without mounting it → add it to `PLUGIN_EXPORT_ALLOWLIST` + `EXPECTED_UNMOUNTED`/`EXPECTED_PARKED` with a parkedReason, or the W1-ARCH-05 gate fails.
4. `gateway-mount-matrix.test.ts` fails if a new registrar name appears without a matrix row, if curated lists drift, or if a Fastify plugin export is neither mounted nor allowlisted.

## Wave 10 Option C note

`backend/etl` is **mounted** on the gateway at `/pipelines` (PG document store via `db/sql/046_…` when `DATABASE_URL` is set). `backend/data-warehouse` was **retired** (topic 15; insights owns `/data-warehouse`).
