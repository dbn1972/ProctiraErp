#!/usr/bin/env node
/**
 * PRC-L351 — unit tests for the FORCE ROW LEVEL SECURITY live catalog gate.
 * Run with: node --test tools/scripts/check-force-rls.test.mjs
 * The psql runner is injected, so no database is needed.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluateForceRls,
  FORCE_RLS_QUERY,
  main,
  parseRows,
  RLS_COUNT_QUERY,
} from './check-force-rls.mjs';

const runner = ({ unforced = '', count = '240' }) => {
  const calls = [];
  const run = (url, sql) => {
    calls.push({ url, sql });
    if (sql === FORCE_RLS_QUERY) return unforced;
    if (sql === RLS_COUNT_QUERY) return `${count}\n`;
    throw new Error(`unexpected SQL ${sql}`);
  };
  return { run, calls };
};
const quiet = (fn) => {
  const { log, error } = console;
  console.log = () => {};
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.log = log;
    console.error = error;
  }
};

test('the catalog query targets RLS-enabled, un-FORCEd public tables', () => {
  assert.match(FORCE_RLS_QUERY, /c\.relrowsecurity/);
  assert.match(FORCE_RLS_QUERY, /NOT c\.relforcerowsecurity/);
  assert.match(FORCE_RLS_QUERY, /n\.nspname = 'public'/);
  assert.match(FORCE_RLS_QUERY, /relkind IN \('r', 'p'\)/);
});

test('passes when every RLS table is FORCEd', () => {
  const r = evaluateForceRls({ unforced: [], rlsTableCount: 240 });
  assert.equal(r.ok, true);
  assert.match(r.notes[0], /all 240 RLS-enabled/);
});

test('fails naming each RLS table without FORCE', () => {
  const r = evaluateForceRls({ unforced: ['fee_invoices', 'guardians'], rlsTableCount: 240 });
  assert.equal(r.ok, false);
  assert.match(r.failures[0], /fee_invoices, guardians/);
});

test('fails closed on an unmigrated schema (zero RLS tables)', () => {
  assert.equal(evaluateForceRls({ unforced: [], rlsTableCount: 0 }).ok, false);
  assert.equal(evaluateForceRls({ unforced: [], rlsTableCount: Number.NaN }).ok, false);
});

test('parseRows trims psql -At output', () => {
  assert.deepEqual(parseRows('a\n b \n\n'), ['a', 'b']);
});

test('CLI: pass, fail, skip, require-live, and psql errors', () => {
  const env = { MIGRATOR_DATABASE_URL: 'postgresql://m@db/p' };
  assert.equal(
    quiet(() => main(['--live'], env, runner({}).run)),
    0,
  );
  assert.equal(
    quiet(() => main(['--live'], env, runner({ unforced: 'staff\n' }).run)),
    1,
  );
  assert.equal(
    quiet(() => main(['--live'], {}, runner({}).run)),
    0,
    'no URL without --require-live skips',
  );
  assert.equal(
    quiet(() => main(['--live', '--require-live'], {}, runner({}).run)),
    1,
  );
  assert.equal(
    quiet(() => main([], env, runner({}).run)),
    2,
    '--live is required',
  );
  const boom = () => {
    throw new Error('connection refused');
  };
  assert.equal(
    quiet(() => main(['--live'], env, boom)),
    1,
  );
  const { run, calls } = runner({});
  quiet(() => main(['--live', '--database-url=postgresql://x@y/z'], env, run));
  assert.equal(calls[0].url, 'postgresql://x@y/z', '--database-url wins over env');
});
