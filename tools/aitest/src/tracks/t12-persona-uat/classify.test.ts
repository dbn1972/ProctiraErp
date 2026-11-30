import { describe, expect, it } from 'vitest';

import { classifyStep, classifyTask, errorTexts, pageErrors, recordAs } from './classify.js';
import { driftCsv, driftRows, failAppCsv, personaCounts, type TaskRecord } from './drift-report.js';
import type { PersonaStep } from './persona-schema.js';
import { expandValue, nameMatcher } from './runner.js';

const step = (over: Partial<PersonaStep> = {}): PersonaStep => ({
  n: 1,
  manualText: 'Select Save.',
  action: 'click',
  target: { role: 'button', name: 'Save' },
  ...over,
});

describe('classifyStep', () => {
  it('passes the manual way and fails on app errors', () => {
    expect(classifyStep(step(), { primaryOk: true, appErrors: [] }).cls).toBe('pass');
    expect(classifyStep(step(), { primaryOk: true, appErrors: ['HTTP 500 /x'] })).toMatchObject({
      cls: 'fail-app',
      completed: false,
    });
    expect(classifyStep(step(), { primaryOk: false, appErrors: [], accessDenied: true }).cls).toBe(
      'fail-app',
    );
  });

  it('reports drift when the control is missing, and the alternative when it worked', () => {
    expect(classifyStep(step(), { primaryOk: false, appErrors: [] })).toMatchObject({
      cls: 'drift',
      completed: false,
    });
    const alt = step({
      alt: { kind: 'confusing', target: { text: 'x' }, observed: 'o', suggested: 's' },
    });
    expect(classifyStep(alt, { primaryOk: false, altOk: true, appErrors: [] })).toMatchObject({
      cls: 'confusing',
      completed: true,
      reason: 'o',
    });
    const conf = step({ confusing: { observed: 'needs class', suggested: 's' } });
    expect(classifyStep(conf, { primaryOk: true, appErrors: [] }).cls).toBe('confusing');
    expect(classifyStep(step({ optional: true }), { primaryOk: false, appErrors: [] }).cls).toBe(
      'pass',
    );
  });

  it('blocks on a documented limitation and flags a stale one as drift', () => {
    const lim = step({
      limitation: {
        manualRef: 'r',
        manualText: 'list shows Unavailable',
        signal: { text: 'Unavailable' },
      },
    });
    expect(
      classifyStep(lim, { primaryOk: false, limitationSeen: true, appErrors: [] }),
    ).toMatchObject({
      cls: 'blocked',
      completed: false,
    });
    expect(classifyStep(lim, { primaryOk: true, limitationSeen: false, appErrors: [] }).cls).toBe(
      'drift',
    );
    expect(classifyStep(step(), { primaryOk: true, appErrors: [], previousFailed: true }).cls).toBe(
      'blocked',
    );
  });
});

describe('classifyTask and recordAs', () => {
  it('combines step verdicts with the result check', () => {
    const ok = { cls: 'pass' as const, completed: true, reason: '' };
    const drift = { cls: 'drift' as const, completed: true, reason: 'd' };
    expect(classifyTask([ok], { ok: true }).cls).toBe('passed');
    expect(classifyTask([ok, drift], { ok: true }).cls).toBe('passed-with-drift');
    expect(classifyTask([ok], { ok: false, reason: 'no result' })).toEqual({
      cls: 'failed',
      reason: 'no result',
    });
    const blocked = {
      cls: 'blocked' as const,
      completed: false,
      reason: 'known limitation documented ...',
    };
    expect(classifyTask([ok, blocked], { ok: false }).cls).toBe('blocked');
    expect(recordAs('failed')).toBe(false);
    expect(recordAs('fail-app')).toBe(false);
    expect(recordAs('blocked')).toBe('skip');
    expect(recordAs('drift')).toBe(true);
  });
});

describe('pageErrors', () => {
  it('reports new error messages, 5xx answers and error alerts, not ones already shown', () => {
    const msg =
      'You do not have permission to make this change. Contact your administrator (ref 1)';
    expect(errorTexts(`x\n${msg}\ny`)).toEqual([msg]);
    expect(pageErrors({ bodyText: msg, bodyBefore: msg, alerts: [], serverErrors: [] })).toEqual(
      [],
    );
    expect(pageErrors({ bodyText: msg, alerts: [msg], serverErrors: [] })).toEqual([
      `message: ${msg}`,
    ]);
    expect(
      pageErrors({
        bodyText: '',
        alerts: ['Saved.'],
        serverErrors: [{ status: 502, url: '/api/x' }],
      }),
    ).toEqual(['HTTP 502 /api/x']);
    expect(
      pageErrors({
        bodyText: '',
        alerts: ['Failed to create offer'],
        serverErrors: [],
        expected: 'failed to create',
      }),
    ).toEqual([]);
  });
});

describe('runner helpers', () => {
  it('expands value tokens', () => {
    const env = { runId: '0a1f', vars: new Map([['loan', 'L-9']]), username: 'u@x', password: 'p' };
    const now = new Date(2026, 1, 28, 9, 5);
    expect(expandValue('{{today}} {{todayPlus:1}} {{nowLocal}}', env, now)).toBe(
      '2026-02-28 2026-03-01 2026-02-28T09:05',
    );
    expect(expandValue('R{{run}} {{runAlpha}} {{var:loan}} {{username}}', env, now)).toBe(
      'R0a1f akbp L-9 u@x',
    );
    expect(() => expandValue('{{var:missing}}', env, now)).toThrow(/not captured/);
  });

  it('exact names accept the required-field marker only', () => {
    const re = nameMatcher('Title', true) as RegExp;
    expect(re.test('Title')).toBe(true);
    expect(re.test('Title *')).toBe(true);
    expect(re.test('Title override')).toBe(false);
    expect(nameMatcher('Title', false)).toBe('Title');
  });
});

describe('drift report', () => {
  const tasks: TaskRecord[] = [
    {
      persona: 'bursar',
      task: 'pay',
      manualRef: '12. Fees § Fee invoices',
      goal: 'g',
      cls: 'passed-with-drift',
      reason: '',
      steps: [
        {
          persona: 'bursar',
          task: 'pay',
          manualRef: '12. Fees § Fee invoices',
          n: 1,
          manualText: 'Select "Pay", now',
          action: 'click',
          cls: 'drift',
          reason: 'r',
          observed: 'button reads Collect',
          suggested: 'Select Collect.',
          ms: 1,
        },
        {
          persona: 'bursar',
          task: 'pay',
          manualRef: '12. Fees § Fee invoices',
          n: 2,
          manualText: 'Save',
          action: 'click',
          cls: 'fail-app',
          reason: 'HTTP 500',
          ms: 1,
        },
        {
          persona: 'bursar',
          task: 'pay',
          manualRef: '12. Fees § Fee invoices',
          n: 3,
          manualText: 'x',
          action: 'click',
          cls: 'confusing',
          reason: 'c',
          observed: 'needs plan',
          suggested: 's',
          ms: 1,
        },
      ],
    },
  ];

  it('lists drift and confusing steps as CSV rows with quoting', () => {
    const rows = driftRows(tasks);
    expect(rows.map((r) => r.kind)).toEqual(['drift', 'confusing']);
    const csv = driftCsv(rows);
    expect(csv.split('\n')[0]).toBe(
      'manual_ref,persona,task,step,manual_text,observed,suggested_text',
    );
    expect(csv).toContain('"Select ""Pay"", now"');
    expect(csv).toContain('[confusing] needs plan');
    expect(failAppCsv(tasks)).toContain('persona:bursar:pay:2');
  });

  it('counts tasks and steps per persona', () => {
    const [c] = personaCounts(tasks);
    expect(c?.tasks).toMatchObject({ total: 1, 'passed-with-drift': 1 });
    expect(c?.steps).toMatchObject({ total: 3, drift: 1, 'fail-app': 1, confusing: 1 });
  });
});
