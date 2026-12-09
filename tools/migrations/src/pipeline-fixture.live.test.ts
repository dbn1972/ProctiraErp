/**
 * PRC-M425 — end-to-end fixture migration on a real Postgres.
 *
 * Runs steps 2-5 of the pipeline (run-full-migration.ts: transformSchema →
 * generateUuids → assignTenant → validateMigration) with the production
 * TABLE_MAPPINGS over a small legacy fixture that stands in for the pgloader
 * output (step 1 needs MySQL and is covered by pgloader-*.test.ts). Each run
 * uses a throwaway database (created and dropped here), so the unqualified
 * migration_uuid_map and the target `public` schema never touch a shared
 * database.
 *
 * CI: the migrations-tools job (ci.yml) runs this against its Postgres
 * service container with MIGRATOR_DATABASE_URL. Fails closed when CI=true or
 * REQUIRE_LIVE_TESTS=1 and no database URL is set (W3-TEST-03).
 */
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assignTenant } from './assign-tenant.js';
import { generateUuids } from './generate-uuids.js';
import { liveDatabaseUrl } from './live-test-db.js';
import { TABLE_MAPPINGS } from './table-mappings.js';
import { transformSchema } from './transform-schema.js';
import type { MigrationConfig } from './types.js';
import { validateMigration } from './validate-migration.js';

const DATABASE_URL = liveDatabaseUrl('pipeline-fixture.live.test');
const DB_NAME = `m425_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const STAGING = 'migration_staging';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Legacy (pgloader-shaped) staging tables: integer keys, CakePHP columns. */
const STAGING_DDL = `
CREATE SCHEMA ${STAGING};
CREATE TABLE ${STAGING}.areas (id int PRIMARY KEY, name text, code text, area_level_id int,
  parent_id int, lft int, rght int, created timestamptz, modified timestamptz);
CREATE TABLE ${STAGING}.institutions (id int PRIMARY KEY, name text, code text, area_id int,
  institution_type_id int, institution_sector_id int, institution_ownership_id int,
  institution_status_id int, created timestamptz, modified timestamptz);
CREATE TABLE ${STAGING}.security_users (id int PRIMARY KEY, first_name text, last_name text,
  date_of_birth date, gender_id int, identity_number text, is_student int, is_staff int,
  created timestamptz, modified timestamptz);
CREATE TABLE ${STAGING}.academic_periods (id int PRIMARY KEY, name text, code text,
  start_date date, end_date date, current int, created timestamptz, modified timestamptz);
CREATE TABLE ${STAGING}.education_grades (id int PRIMARY KEY, name text, code text, "order" int,
  created timestamptz, modified timestamptz);
CREATE TABLE ${STAGING}.institution_classes (id int PRIMARY KEY, institution_id int,
  education_grade_id int, academic_period_id int, name text, capacity int,
  created timestamptz, modified timestamptz);
CREATE TABLE ${STAGING}.institution_students (id int PRIMARY KEY, student_id int,
  institution_id int, education_grade_id int, institution_class_id int, academic_period_id int,
  student_status_id int, start_date date, end_date date, created timestamptz, modified timestamptz);
CREATE TABLE ${STAGING}.education_subjects (id int PRIMARY KEY, name text, code text,
  created timestamptz, modified timestamptz);
CREATE TABLE ${STAGING}.institution_subjects (id int PRIMARY KEY, institution_id int,
  education_subject_id int, education_grade_id int, created timestamptz, modified timestamptz);
`;

const STAGING_ROWS = `
INSERT INTO ${STAGING}.areas VALUES
  (1, 'Country', 'C', 1, NULL, 1, 4, now(), now()),
  (2, 'District', 'D', 2, 1, 2, 3, now(), now());
INSERT INTO ${STAGING}.institutions VALUES (10, 'Sunrise School', 'SUN', 2, 1, 2, 3, 1, now(), now());
INSERT INTO ${STAGING}.security_users VALUES
  (100, 'Asha', 'Rao', '2012-04-01', 2, 'S-100', 1, 0, now(), now()),
  (101, 'Ravi', 'Kumar', '2011-09-12', 1, 'S-101', 1, 0, now(), now()),
  (200, 'Meera', 'Iyer', '1985-01-20', 2, 'T-200', 0, 1, now(), now());
INSERT INTO ${STAGING}.academic_periods VALUES (30, '2025-26', 'AY25', '2025-06-01', '2026-03-31', 1, now(), now());
INSERT INTO ${STAGING}.education_grades VALUES (40, 'Grade 6', 'G6', 6, now(), now());
INSERT INTO ${STAGING}.institution_classes VALUES (50, 10, 40, 30, '6-A', 40, now(), now());
INSERT INTO ${STAGING}.institution_students VALUES
  (60, 100, 10, 40, 50, 30, 1, '2025-06-01', NULL, now(), now()),
  (61, 101, 10, 40, 50, 30, 2, '2025-06-01', '2025-12-01', now(), now());
INSERT INTO ${STAGING}.education_subjects VALUES (70, 'Mathematics', 'MATH', now(), now());
INSERT INTO ${STAGING}.institution_subjects VALUES (80, 10, 70, 40, now(), now());
`;

/** Target tables as Prisma leaves them before step 2: text keys, nullable tenant_id. */
function targetDdl(): string {
  const tables = new Map<string, Set<string>>();
  for (const m of TABLE_MAPPINGS) {
    const cols = tables.get(m.targetTable) ?? new Set<string>();
    for (const c of m.columns) cols.add(c.target);
    tables.set(m.targetTable, cols);
  }
  const typed: Record<string, string> = {
    id: 'text PRIMARY KEY',
    level: 'smallint',
    lft: 'int',
    rgt: 'int',
    capacity: 'int',
    order: 'int',
    date_of_birth: 'date',
    start_date: 'date',
    end_date: 'date',
    enrolled_at: 'date',
    exited_at: 'date',
    created_at: 'timestamptz',
    updated_at: 'timestamptz',
  };
  const ddl = [
    `CREATE TABLE public.tenants (id uuid PRIMARY KEY, name text NOT NULL, slug text UNIQUE NOT NULL,
       config jsonb, status text, created_at timestamptz, updated_at timestamptz);`,
  ];
  for (const [table, cols] of tables) {
    const defs = [...cols].map((c) => `"${c}" ${typed[c] ?? 'text'}`);
    if (table === 'geographic_areas') defs.push('path text');
    defs.push('tenant_id uuid');
    ddl.push(`CREATE TABLE public."${table}" (${defs.join(', ')});`);
  }
  return ddl.join('\n');
}

describe.skipIf(!DATABASE_URL)('PRC-M425 end-to-end fixture migration (steps 2-5)', () => {
  let admin: Pool;
  let db: Pool;
  let config: MigrationConfig;

  beforeAll(async () => {
    admin = new Pool({ connectionString: DATABASE_URL, max: 1 });
    await admin.query(`CREATE DATABASE "${DB_NAME}"`);
    const url = new URL(DATABASE_URL!);
    url.pathname = `/${DB_NAME}`;
    db = new Pool({ connectionString: url.toString(), max: 2 });
    await db.query(STAGING_DDL);
    await db.query(STAGING_ROWS);
    await db.query(targetDdl());
    config = {
      pg: {
        host: decodeURIComponent(url.hostname),
        port: Number(url.port || 5432),
        database: DB_NAME,
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        schema: 'public',
      },
      stagingSchema: STAGING,
      batchSize: 2,
      defaultTenantName: 'Fixture School Board',
      defaultTenantSlug: 'fixture-board',
    } as unknown as MigrationConfig;
  });

  afterAll(async () => {
    await db?.end();
    await admin?.query(`DROP DATABASE IF EXISTS "${DB_NAME}" WITH (FORCE)`);
    await admin?.end();
  });

  it('migrates the fixture: every step succeeds and validation passes', async () => {
    const transform = await transformSchema(config);
    expect(transform.errors).toEqual([]);
    expect(transform.rowsProcessed).toBe(13);

    const uuids = await generateUuids(config);
    expect(uuids.errors).toEqual([]);
    expect(uuids.status).not.toBe('error');

    const tenant = await assignTenant(config);
    expect(tenant.errors).toEqual([]);
    expect(tenant.status).not.toBe('error');

    const validation = await validateMigration(config);
    expect(validation.errors).toEqual([]);
    expect(validation.status).not.toBe('error');
  });

  it('target rows hold UUID keys, remapped foreign keys and the default tenant', async () => {
    const tenantId = (
      await db.query<{ id: string }>(`SELECT id::text FROM public.tenants WHERE slug = $1`, [
        'fixture-board',
      ])
    ).rows[0]?.id;
    expect(tenantId).toMatch(UUID_RE);

    for (const table of new Set(TABLE_MAPPINGS.map((m) => m.targetTable))) {
      const rows = (await db.query(`SELECT id, tenant_id::text AS t FROM public."${table}"`)).rows;
      expect(rows.length, table).toBeGreaterThan(0);
      for (const r of rows) {
        expect(r.id, table).toMatch(UUID_RE);
        expect(r.t, table).toBe(tenantId);
      }
    }

    // Students/staff split of security_users and the enum maps.
    const students = (
      await db.query(`SELECT id, first_name, gender FROM public.students ORDER BY first_name`)
    ).rows;
    expect(students.map((s) => [s.first_name, s.gender])).toEqual([
      ['Asha', 'female'],
      ['Ravi', 'male'],
    ]);
    expect((await db.query(`SELECT first_name FROM public.staff`)).rows).toEqual([
      { first_name: 'Meera' },
    ]);

    // Enrollments point at the migrated student, class, institution and period UUIDs.
    const enrollments = (
      await db.query(`
        SELECT s.first_name, e.status, c.name AS class_name, i.name AS institution, p.name AS period
          FROM public.enrollments e
          JOIN public.students s ON s.id = e.student_id
          JOIN public.classes c ON c.id = e.class_id
          JOIN public.institutions i ON i.id = e.institution_id
          JOIN public.academic_periods p ON p.id = e.academic_period_id
         ORDER BY s.first_name`)
    ).rows;
    expect(enrollments).toEqual([
      {
        first_name: 'Asha',
        status: 'ENROLLED',
        class_name: '6-A',
        institution: 'Sunrise School',
        period: '2025-26',
      },
      {
        first_name: 'Ravi',
        status: 'TRANSFERRED',
        class_name: '6-A',
        institution: 'Sunrise School',
        period: '2025-26',
      },
    ]);

    // Area hierarchy: child points at the parent's UUID; materialized path built.
    const areas = (
      await db.query(`
        SELECT a.name, a.path, p.name AS parent
          FROM public.geographic_areas a
          LEFT JOIN public.geographic_areas p ON p.id = a.parent_id
         ORDER BY a.name`)
    ).rows;
    expect(areas).toEqual([
      { name: 'Country', path: 'Country', parent: null },
      { name: 'District', path: 'Country/District', parent: 'Country' },
    ]);
  });
});
