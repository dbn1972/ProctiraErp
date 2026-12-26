/**
 * G-003 gateway mount matrix — TypeScript source of truth.
 *
 * Documents which `packages/backend/*` plugins (and gateway UI plugins) are
 * live on the api-gateway. Keep in sync with:
 *   - `DOMAIN_REGISTRAR_NAMES` in `domain-plugins.ts`
 *   - `docs/audits/GATEWAY_MOUNT_MATRIX.md`
 *
 * RBAC: `rbacPlugin` is registered on the gateway (G-101). Mutating routes are
 * gated; see also G-105 audit trail and G-106 suspend gate in `app.ts`.
 */

export type PersistenceKind = 'prisma+rls' | 'raw-pg' | 'mixed' | 'in-memory' | 'ui-seed' | 'n/a';

export interface MountMatrixEntry {
  /** `packages/backend/<dir>` name, or a gateway-only id (e.g. `insights-ui`). */
  package: string;
  /** Whether routes for this entry are served by the gateway today. */
  mounted: boolean;
  /** URL prefixes under `/api/v1` (proxyPrefixes and/or plugin native prefixes). */
  prefixes: readonly string[];
  persistence: PersistenceKind;
  /** Fine-grained permission checks via `rbacPlugin` (G-101). */
  rbacWired: boolean;
  notes: string;
  /**
   * When set, this entry is backed by a `DOMAIN_REGISTRARS` name in
   * `domain-plugins.ts`. Gateway-only mounts (auth) omit this.
   */
  registrarName?: string;
  /**
   * G-605 — formally parked (not productized for gateway composition).
   * Packages exist under packages/backend/* but stay unmounted by decision.
   */
  parked?: boolean;
  /** Human-readable park rationale when `parked: true`. */
  parkedReason?: string;
}

/**
 * Packages under `packages/backend/*` that are mounted live on the gateway
 * (via `DOMAIN_REGISTRARS` or direct `app.ts` registration).
 */
export const EXPECTED_MOUNTED: readonly string[] = [
  'assessment',
  'attendance',
  'audit',
  'auth',
  'billing',
  'communication',
  'curriculum',
  'developer-portal',
  'etl',
  'examination',
  'fees',
  'gradebook',
  'health',
  'hostel',
  'institution',
  'library',
  'lms',
  'notification',
  'parent-portal',
  'privacy',
  'providers',
  'registration',
  'report',
  'scholarship',
  'staff',
  'student',
  'tenant',
  'timetable',
  'transport',
  'workflow',
] as const;

/**
 * Packages under `packages/backend/*` that export plugins but are NOT mounted
 * on the gateway (routes fall through to proxy or are absent).
 */
export const EXPECTED_UNMOUNTED: readonly string[] = [
  'admin-dashboard',
  'custom-field',
  'dashboards',
  'data-warehouse',
  'install',
  'plugin',
  'policy',
  'theme',
] as const;

/**
 * W1-ARCH-05 — packages that export a Fastify plugin (`fp` / `fastify-plugin`)
 * but are intentionally NOT registered on the gateway.
 */
export const PLUGIN_EXPORT_ALLOWLIST: readonly string[] = [
  'admin-dashboard',
  'custom-field',
  'dashboards',
  'data-warehouse',
  'install',
  'plugin',
  'policy',
  'theme',
] as const;

/**
 * G-605 / G-924 — formally PARKED packages (equals EXPECTED_UNMOUNTED: every
 * unmounted package carries a decision + rationale; no "undecided" rows).
 * Decision: packages exist but are not composed onto the gateway until
 * product UI + durable persistence are ready; theme prefix conflicts with
 * platform-admin stub. Memory-only domains remain parked until durable
 * production adapters and behavioral evidence exist.
 */
export const EXPECTED_PARKED: readonly string[] = [
  'admin-dashboard',
  'custom-field',
  'dashboards',
  'data-warehouse',
  'install',
  'plugin',
  'policy',
  'theme',
] as const;

/**
 * Full matrix rows: every `packages/backend/*` package plus gateway UI-only
 * registrars (`insights`, `platform-admin`, `workflow` UI).
 */
export const MOUNT_MATRIX: readonly MountMatrixEntry[] = [
  // —— Mounted domain packages (DOMAIN_REGISTRARS) ——
  {
    package: 'student',
    mounted: true,
    prefixes: ['/students', '/enrollments', '/transfers'],
    persistence: 'prisma+rls',
    rbacWired: true,
    notes:
      'Prisma when DATABASE_URL set, else in-memory. G-701: /enrollments + /students/import mounted (pg enrollment repo on 001/021). G-914: /students/:id/{photo,id-card.pdf,siblings,consents,discipline,attendance-heatmap} on 035 (no new prefix). W1-SEC-02: student route guards (read + write/delete).',
    registrarName: 'student',
  },
  {
    package: 'institution',
    mounted: true,
    prefixes: [
      '/institutions',
      '/areas',
      '/academic-periods',
      '/grades',
      '/classes',
      '/subjects',
      '/institution-subjects',
      '/infrastructure',
    ],
    persistence: 'mixed',
    rbacWired: true,
    notes:
      'Prisma when DATABASE_URL set, else in-memory. G-901: academic periods / grades / classes / subjects (Prisma or in-memory look-alike) + infrastructure hierarchy (raw-pg on db/sql/027 with RLS, else tenant-partitioned in-memory) mounted by institutionPlugin. Area tree mounts when DATABASE_URL is set. GET /institutions/directory-context returns tenant-scoped enrolment, staff, and today-attendance aggregates (null when the table is absent).',
    registrarName: 'institution',
  },
  {
    package: 'staff',
    mounted: true,
    prefixes: ['/staff'],
    persistence: 'prisma+rls',
    rbacWired: true,
    notes:
      'Staff/HR CRUD + G-918 ops; domain RBAC via staff-access; gateway PATH_RESOURCE_MAP + onRequest gate (G-101/G-702).',
    registrarName: 'staff',
  },
  {
    package: 'attendance',
    mounted: true,
    prefixes: ['/attendance'],
    persistence: 'prisma+rls',
    rbacWired: true,
    notes:
      'Prisma when DATABASE_URL set, else in-memory. G-919: /attendance/regularisation, /leave-requests, /devices, /ingest on 042 (FORCE RLS); EARLY_DEPARTURE present-partial 0.5. Self-contained request/approve (not WorkflowService). X2: ABSENT-today marks publish to the in-process absence-alert bus (tenant opt-in absenceAlertSmsTemplateId in attendance.settings).',
    registrarName: 'attendance',
  },
  {
    package: 'examination',
    mounted: true,
    prefixes: ['/examinations'],
    persistence: 'prisma+rls',
    rbacWired: true,
    notes:
      'Exams + results + documents + ops (invigilators/seating/double-entry/re-eval); Prisma + raw SQL 036 when DATABASE_URL set. Domain RBAC via examination-access (mutations assertExaminationAccess); gateway PATH_RESOURCE_MAP + onRequest gate (G-101/G-702).',
    registrarName: 'examination',
  },
  {
    package: 'assessment',
    mounted: true,
    prefixes: [
      '/assessments',
      '/grading-schemes',
      '/assessment-items',
      '/outcomes',
      '/results',
      '/report-cards',
    ],
    persistence: 'prisma+rls',
    rbacWired: true,
    notes:
      'Proxy prefix `/assessments`; `/report-cards` uses createReportCard*Repository() (PG/`024` when DATABASE_URL, else memory). Durable HTML also via gradebook `/gradebook/report-cards`. CA-sealed PDF = PRD-011 NON-GOAL.',
    registrarName: 'assessment',
  },
  {
    package: 'timetable',
    mounted: true,
    prefixes: ['/timetable'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (003 + 041) when DATABASE_URL set. Domain RBAC via timetable-access; meeting/substitution clashes → 409. G-917 generation-jobs + teacher-absences. AIT-T12-008 GET /timetable/staff-names (id + names, school-staff roles). iCal/federation = PRD-013 NON-GOAL.',
    registrarName: 'timetable',
  },
  {
    package: 'gradebook',
    mounted: true,
    prefixes: ['/gradebook'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (003/004/032) when DATABASE_URL set. Domain RBAC via gradebook-access (mutations). Transcript HMAC stub; CA-sealed PDF = PRD-011 NON-GOAL.',
    registrarName: 'gradebook',
  },
  {
    package: 'curriculum',
    mounted: true,
    prefixes: ['/curriculum'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (033_curriculum_schema.sql) when DATABASE_URL set; else in-memory. Syllabus units, lesson plans, outcomes, coverage % (G-923).',
    registrarName: 'curriculum',
  },
  {
    package: 'lms',
    mounted: true,
    prefixes: ['/lms'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (026_lms_schema.sql + 038_lms_depth_schema.sql) when DATABASE_URL set; else in-memory. Board/school scoped assignments · homework · quizzes · Spiral PAL (G-801/G-802) plus question bank, rubrics, uploads, discussions, content library, class analytics (G-915).',
    registrarName: 'lms',
  },
  {
    package: 'scholarship',
    mounted: true,
    prefixes: ['/scholarships'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (016_scholarships_schema.sql + 104_scholarship_application_documents.sql) when DATABASE_URL set; else in-memory + demo seed (G-204). Supporting files use @proctira/storage (S3/MinIO) or local disk.',
    registrarName: 'scholarship',
  },
  {
    package: 'health',
    mounted: true,
    prefixes: ['/health'],
    persistence: 'mixed',
    rbacWired: true,
    notes:
      'Counselling + profile/screening PHI + special-needs via raw pg when DATABASE_URL (G-203). Also mounts healthUiPlugin; its list aggregates are folded from domain rows (allergies/conditions, diagnoses/plans, screening programs, sessions) with the demo seed limited to dev/test (G-912).',
    registrarName: 'health',
  },
  {
    package: 'notification',
    mounted: true,
    prefixes: ['/notifications'],
    persistence: 'mixed',
    rbacWired: true,
    notes:
      'Deliveries via HybridNotificationRepository (PG when DATABASE_URL); prefs/devices raw pg when DATABASE_URL (005); providers sandbox/WAIVED (G-207). X2: absence-alert SMS consumer to actively linked guardians (category attendance).',
    registrarName: 'notification',
  },
  {
    package: 'transport',
    mounted: true,
    prefixes: ['/transport'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (006 + 045 G-920) when DATABASE_URL; GPS ingest + live map, trip attendance, alerts; fees via FeesService (G-903). SVG map (no MapLibre).',
    registrarName: 'transport',
  },
  {
    package: 'communication',
    mounted: true,
    prefixes: ['/communication'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (007+044) when DATABASE_URL; sandbox delivery + WhatsApp adapter (G-604/G-922). Live Twilio/SES/WhatsApp residual.',
    registrarName: 'communication',
  },
  {
    package: 'hostel',
    mounted: true,
    prefixes: ['/hostel'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (008 + 040_hostel_ops_schema.sql) when DATABASE_URL; allocation invoices → fees ledger (G-921).',
    registrarName: 'hostel',
  },
  {
    package: 'library',
    mounted: true,
    prefixes: ['/library'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (009 + 039_library_ops_schema.sql) when DATABASE_URL; fines → fees ledger via shared FeesService (G-603/G-916).',
    registrarName: 'library',
  },
  {
    package: 'parent-portal',
    mounted: true,
    prefixes: ['/parent-portal', '/student-portal'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg (010_parent_portal_schema.sql) when DATABASE_URL set. G-904 academic reads + /student-portal/me self-binding. Fee routes delegate to backend-fees (G-903) with parent self-binding.',
    registrarName: 'parent-portal',
  },
  {
    package: 'fees',
    mounted: true,
    prefixes: ['/fees'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'feesPlugin (G-201/G-903); raw pg 010+011+031 when DATABASE_URL set; else shared in-memory. Structures/concessions/refunds/recon + overdue reminder feed. Sandbox PSP by default; with fees live (PROVIDER_MODE_FEES/PROVIDER_MODE) and full Razorpay config the RazorpayPaymentAdapter and the signed /fees/webhooks/razorpay route are mounted (PR A T1.7); staff counter tenders (cash, upi, card) settle offline in live mode (D-UFG-01).',
    registrarName: 'fees',
  },
  {
    package: 'registration',
    mounted: true,
    prefixes: ['/registrations', '/admissions'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'Raw pg 014 waitlist/interview + 034 enquiry/merit/seat/offer when DATABASE_URL set; else in-memory (G-205/G-717/G-906). Auto-enrol via student + enrollment services on offer accept.',
    registrarName: 'registration',
  },
  {
    package: 'developer-portal',
    mounted: true,
    prefixes: ['/developer'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'G-607: AuthZ via rbacPlugin; gateway rate-limit applies. Live IdP key mint residual. Postgres when DATABASE_URL is set — createDeveloperPortalRepository returns HybridDeveloperPortalRepository over four dedicated developer_portal_* tables (055/089/093/094); in-memory only via assertInMemoryFallbackAllowed, which throws in production. PRC-H046: with QUEUE_BACKEND/RABBITMQ_URL the webhook delivery worker runs in-process (onReady/onClose); event fan-out is opt-in via WEBHOOK_FANOUT_EVENTS (no event catalogue by default) and fanned-out deliveries are unsigned (only secret hashes are stored).',
    registrarName: 'developer',
  },

  // —— Mounted outside DOMAIN_REGISTRARS ——
  {
    package: 'auth',
    mounted: true,
    prefixes: ['/auth'],
    persistence: 'mixed',
    rbacWired: true,
    notes:
      "Registered directly in `app.ts` (not DOMAIN_REGISTRARS). JWT + sessions; `rbacPlugin` registered (G-101). Postgres when DATABASE_URL is set, but via PgDocumentCollection logical keys in the shared `control_plane_documents` table (auth.keycloak_identities / auth.users / auth.tenants / auth.otp_challenges / auth.invites) — these are NOT real relations, `to_regclass` returns NULL and no `auth` schema exists. That table's RLS policy accepts `app.platform_admin=1`, which the document store binds on every call, so it does not isolate tenants: see docs/audits/SEC_CONTROL_PLANE_DOCUMENT_ISOLATION.md (P0, open).",
  },
  {
    package: 'audit',
    mounted: true,
    prefixes: ['/audit-logs'],
    persistence: 'raw-pg',
    rbacWired: true,
    notes:
      'auditPlugin + mutating onResponse trail in `app.ts` (G-105). Raw pg 022/028 when DATABASE_URL (G-704): append-only trigger + sha256 hash chain with `/chain/verify`, DSAR export, runtime retention scheduler (G-913). Prefix `/audit-logs` avoids clash with platform-admin GET `/audit` stub.',
  },
  {
    package: 'billing',
    mounted: true,
    prefixes: ['/billing'],
    persistence: 'mixed',
    rbacWired: true,
    notes:
      'billingPlugin mounted in `app.ts` (G-106); RBAC resource `platform` via PATH_RESOURCE_MAP + onRequest. Suspend gate also checks JWT store. Postgres when DATABASE_URL is set (createBillingRepository returns PgBillingRepository), but via PgDocumentCollection logical keys in the shared `control_plane_documents` table (billing.plans / subscriptions / entitlements / usage) — not dedicated tables. That table does not isolate tenants: see docs/audits/SEC_CONTROL_PLANE_DOCUMENT_ISOLATION.md (P0, open).',
  },
  {
    package: 'providers',
    mounted: true,
    prefixes: ['/providers'],
    persistence: 'in-memory',
    rbacWired: true,
    notes:
      'providersPlugin mounted in `app.ts` under `/api/v1` (G-7). Capability discovery + sandbox PSP/SMS/email/push. Platform IdP is Keycloak (ADR-001); sandbox IdP mint is CI-only. Live PSP/Twilio/FCM remain secret-gated.',
  },
  {
    package: 'tenant',
    registrarName: 'tenant-admin',
    mounted: true,
    prefixes: ['/tenant-lifecycle', '/tenant', '/scim'],
    persistence: 'mixed',
    rbacWired: true,
    notes:
      'tenantLifecyclePlugin at `/tenant-lifecycle` (G-106); platform-admin UI still owns `/tenants`. Suspend gate wired on mutating routes. G-910: `/tenant/{roles,permissions,users,settings}` admin console via tenantAdminPlugin (control_plane_documents on db/sql/022 when DATABASE_URL, RLS; else in-memory), RBAC `tenant` → `user`. G-924: SCIM 2.0 `/scim/v2/{Users,Groups,ServiceProviderConfig,ResourceTypes,Schemas}` over the same directory (RBAC `scim` → `user`).',
  },

  // —— Gateway UI-only registrars (no packages/backend package) ——
  {
    package: 'insights-ui',
    mounted: true,
    prefixes: ['/data-warehouse'],
    persistence: 'mixed',
    rbacWired: true,
    notes:
      'insightsUiPlugin with PG store when DATABASE_URL set (020; G-209). G-809: GET /reports/board/:boardId/summary. G-909: catalogue generate/schedules/dashboard served by backend-report; this plugin keeps board rollup + /data-warehouse. Gateway RBAC resource `report` via PATH_RESOURCE_MAP.',
    registrarName: 'insights',
  },
  {
    package: 'platform-admin-ui',
    mounted: true,
    prefixes: ['/tenants', '/plugins', '/break-glass', '/plans', '/themes', '/platform', '/audit'],
    persistence: 'ui-seed',
    rbacWired: true,
    notes:
      'platformAdminUiPlugin stub/scaffold APIs; real audit/billing/tenant lifecycle mounted separately in app.ts (G-104/G-105/G-106).',
    registrarName: 'platform-admin',
  },
  {
    package: 'workflow-ui',
    mounted: true,
    prefixes: ['/workflows'],
    persistence: 'mixed',
    rbacWired: true,
    notes:
      'G-924: workflowUiPlugin now served by EngineBackedWorkflowUiStore — the same `@proctira/backend-workflow` repositories as `/workflow-engine` (db/sql/025 when DATABASE_URL, else in-memory), so UI steps/approvals are engine definitions/transitions with audit. The former workflow-ui PG store is retained only for the isolated plugin unit test. Registrar name `workflow`. Gateway RBAC resource `workflow` via PATH_RESOURCE_MAP.',
    registrarName: 'workflow',
  },

  // —— Unmounted packages/backend/* ——
  {
    package: 'admin-dashboard',
    mounted: false,
    prefixes: ['/admin/scalability'],
    persistence: 'n/a',
    rbacWired: false,
    parked: true,
    parkedReason:
      'G-924 PARKED (superseded) — platform-admin UI + insights own every dashboard surface; package kept only for its aggregation helpers. Retire when no importer remains.',
    notes: 'Plugin exists; not registered on gateway.',
  },
  {
    package: 'custom-field',
    mounted: false,
    prefixes: ['/custom-fields'],
    persistence: 'n/a',
    rbacWired: false,
    parked: true,
    parkedReason:
      'P0-01 PARKED — no durable Postgres schema or repository exists. The prior unconditional registrar made every DATABASE_URL-backed gateway fail during startup. Re-enable only with tenant-scoped durable persistence and production-adapter evidence.',
    notes:
      'Package remains available for isolated development/tests; it is not composed into the production gateway.',
  },
  {
    package: 'dashboards',
    mounted: false,
    prefixes: ['/dashboards'],
    persistence: 'n/a',
    rbacWired: false,
    parked: true,
    parkedReason:
      'P0-01 PARKED — no durable dashboard aggregate repository exists. The prior unconditional registrar made every DATABASE_URL-backed gateway fail during startup. Role dashboards remain available through backend-report.',
    notes:
      'Package remains available for isolated development/tests; it is not composed into the production gateway.',
  },
  {
    package: 'data-warehouse',
    mounted: false,
    prefixes: ['/warehouses'],
    persistence: 'n/a',
    rbacWired: false,
    parked: true,
    parkedReason:
      "G-924 PARKED (superseded) — `/data-warehouse` served by insights UI with PG store (G-209); warehouse package's connector model needs an ETL runtime that is not funded this wave.",
    notes: 'Unmounted; insights UI owns `/data-warehouse` (G-209).',
  },
  {
    package: 'etl',
    mounted: true,
    prefixes: ['/pipelines'],
    persistence: 'raw-pg',
    rbacWired: true,
    registrarName: 'etl',
    notes:
      'Wave 10 Option C — unparked. PG document store (046) when DATABASE_URL; else in-memory. Insights still owns /data-warehouse.',
  },
  {
    package: 'install',
    mounted: false,
    prefixes: ['/install'],
    persistence: 'n/a',
    rbacWired: false,
    parked: true,
    parkedReason:
      'G-924 PARKED (out of scope for gateway) — install wizard is portal/demo scoped and must never be reachable on a live tenant gateway.',
    notes: 'Unmounted; install wizard is portal/demo scoped.',
  },
  {
    package: 'plugin',
    mounted: false,
    prefixes: ['/plugins'],
    persistence: 'n/a',
    rbacWired: false,
    parked: true,
    parkedReason:
      'G-924 PARKED (superseded) — `/plugins` served by platform-admin UI; marketplace runtime deferred.',
    notes: 'Unmounted; `/plugins` served by platform-admin UI stub.',
  },
  {
    package: 'policy',
    mounted: false,
    prefixes: ['/policies'],
    persistence: 'n/a',
    rbacWired: false,
    parked: true,
    parkedReason:
      "G-924 PARKED (superseded) — retention is enforced at runtime by the audit RetentionScheduler (G-913); policy package's generic engine has no other consumer.",
    notes: 'Unmounted (G-106).',
  },
  {
    package: 'privacy',
    mounted: true,
    prefixes: ['/privacy'],
    persistence: 'raw-pg',
    rbacWired: true,
    registrarName: 'privacy',
    notes:
      'W1-ARCH-05: composed. PostgreSQL repository when DATABASE_URL is configured; shared in-memory fallback only in allowed development/test modes. Legal hold + erasure HTTP routes (W1-SEC-06).',
  },
  {
    package: 'report',
    mounted: true,
    prefixes: ['/reports'],
    persistence: 'mixed',
    rbacWired: true,
    registrarName: 'report',
    notes:
      'G-909: reportCataloguePlugin — real CSV/XLSX/PDF artefacts (sha256), cadence schedules + in-process scheduler, role dashboards. PG 037 when DATABASE_URL, else in-memory; local-disk blobs unless S3_* is set. Insights UI still serves GET /reports/board/:boardId/summary and /data-warehouse.',
  },
  {
    package: 'theme',
    mounted: false,
    prefixes: ['/themes'],
    persistence: 'n/a',
    rbacWired: false,
    parked: true,
    parkedReason:
      'G-605 PARKED — `/themes` owned by platform-admin UI stub; mounting themePlugin would conflict.',
    notes: 'Formally PARKED (G-605); platform-admin owns `/themes`.',
  },
  {
    package: 'workflow',
    mounted: true,
    prefixes: ['/workflow-engine'],
    persistence: 'raw-pg',
    rbacWired: true,
    registrarName: 'workflow-engine',
    notes:
      'G-715: real workflowPlugin (definitions/instances/transitions+audit/cases) mounted under `/workflow-engine`; Pg on db/sql/025 when DATABASE_URL set, else in-memory. `/workflows` stays with workflow-ui. Gateway RBAC resource `workflow` via PATH_RESOURCE_MAP.',
  },
] as const;

/** A parked `packages/backend/*` package that was deleted. */
export interface RetiredPackageEntry {
  package: string;
  /** Prefixes the package used to own; they stay excluded from the service router. */
  prefixes: readonly string[];
  decision: string;
}

/**
 * Owner decision 2026-11-21 (topic 15): parked packages with no gateway
 * consumer are deleted, so their findings close by deletion. Their prefixes
 * stay in PARKED_GATEWAY_PREFIXES so a SERVICE_ROUTES entry cannot proxy them
 * to a standalone service either.
 */
export const RETIRED_PACKAGES: readonly RetiredPackageEntry[] = [
  {
    package: 'survey',
    prefixes: ['/surveys'],
    decision: 'Topic 15 retire (owner 2026-11-21); was G-605 PARKED with no gateway consumer.',
  },
];

/**
 * Prefixes intentionally unavailable on the canonical gateway.
 *
 * The service router must exclude these too; otherwise an operator-provided
 * SERVICE_ROUTES entry could silently remount a package whose production
 * persistence and review gates are not ready.
 */
export const PARKED_GATEWAY_PREFIXES: readonly string[] = [
  ...MOUNT_MATRIX.filter((row) => row.parked === true).flatMap((row) => row.prefixes),
  ...RETIRED_PACKAGES.flatMap((row) => row.prefixes),
];

/** Registrar names documented in the matrix (must match DOMAIN_REGISTRAR_NAMES). */
export const MATRIX_REGISTRAR_NAMES: readonly string[] = MOUNT_MATRIX.filter(
  (row) => row.registrarName !== undefined,
).map((row) => row.registrarName!);

/** Backend package dirs that appear as matrix rows (excluding *-ui gateway ids). */
export const MATRIX_BACKEND_PACKAGES: readonly string[] = MOUNT_MATRIX.map(
  (row) => row.package,
).filter((pkg) => !pkg.endsWith('-ui'));
