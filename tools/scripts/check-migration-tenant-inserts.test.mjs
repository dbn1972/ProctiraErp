#!/usr/bin/env node
/** Run with: node --test tools/scripts/check-migration-tenant-inserts.test.mjs */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { findTenantInserts } from './check-migration-tenant-inserts.mjs';

// D36: the only tenant row a numbered migration may insert is the reserved
// platform audit tenant, marked is_platform = true, as a single-row VALUES.
const RESERVED = 'ffffffff-ffff-4fff-bfff-00000000d036';
const reservedInsert = (isPlatform = 'true') =>
  `INSERT INTO tenants (id, name, slug, status, timezone, config, is_platform)\n` +
  `VALUES ('${RESERVED}', 'Proctira platform audit (reserved)', '_platform-audit', 'active', 'UTC', '{}'::jsonb, ${isPlatform})\n` +
  `ON CONFLICT (id) DO NOTHING;`;

test('D36: allows the reserved platform audit tenant row marked is_platform', () => {
  const files = [{ name: '360_platform_audit_tenant.sql', sql: reservedInsert() }];
  assert.deepEqual(findTenantInserts(files), []);
});

test('D36: still flags a demo tenant insert', () => {
  const files = [
    {
      name: '362_demo.sql',
      sql: "INSERT INTO tenants (id, name, slug, is_platform) VALUES ('00000000-0000-4000-8000-000000000001', 'Demo', 'demo', false);",
    },
  ];
  assert.deepEqual(findTenantInserts(files), ['362_demo.sql']);
});

test('D36: flags the reserved id when is_platform is not true', () => {
  const files = [
    { name: '362_false.sql', sql: reservedInsert('false') },
    {
      name: '363_no_column.sql',
      sql: `INSERT INTO tenants (id, name, slug) VALUES ('${RESERVED}', 'x', 'y');`,
    },
  ];
  assert.deepEqual(findTenantInserts(files), ['362_false.sql', '363_no_column.sql']);
});

test('D36: flags a multi-row insert that mixes the reserved row with another tenant', () => {
  const files = [
    {
      name: '362_multi.sql',
      sql:
        `INSERT INTO tenants (id, name, slug, is_platform) VALUES ` +
        `('${RESERVED}', 'r', '_platform-audit', true), ` +
        `('00000000-0000-4000-8000-000000000002', 'Other', 'other', true);`,
    },
  ];
  assert.deepEqual(findTenantInserts(files), ['362_multi.sql']);
});

test('D36: flags a file with the reserved insert plus a second tenant insert', () => {
  const files = [
    {
      name: '362_two.sql',
      sql: `${reservedInsert()}\nINSERT INTO tenants (id, slug) VALUES ('x', 'y');`,
    },
    {
      name: '363_select.sql',
      sql: `${reservedInsert()}\nINSERT INTO tenants (id, slug, is_platform) SELECT id, slug, true FROM other;`,
    },
  ];
  assert.deepEqual(findTenantInserts(files), ['362_two.sql', '363_select.sql']);
});

test('flags a numbered migration that inserts a tenant', () => {
  const files = [
    { name: '130_new_feature.sql', sql: "INSERT INTO tenants (id, slug) VALUES ('x', 'y');" },
    { name: '131_other.sql', sql: 'insert into public.tenants(id) values (1);' },
  ];
  assert.deepEqual(findTenantInserts(files), ['130_new_feature.sql', '131_other.sql']);
});

test('allows seed files, legacy allowlist, comments and other tables', () => {
  const files = [
    { name: '130b_demo_seed.sql', sql: "INSERT INTO tenants (id) VALUES ('x');" },
    { name: '071_cross_domain_fk_constraints.sql', sql: 'INSERT INTO tenants (id) VALUES (1);' },
    { name: '132_doc.sql', sql: '-- never INSERT INTO tenants (id) here\nSELECT 1;' },
    { name: '133_settings.sql', sql: 'INSERT INTO tenant_settings (id) VALUES (1);' },
  ];
  assert.deepEqual(findTenantInserts(files), []);
});
