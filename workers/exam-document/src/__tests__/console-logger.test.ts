/**
 * Prod-readiness Track 3: the worker's console JSON logger never writes
 * personal data or credentials to stdout.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { consoleJsonLogger } from '../main.js';

describe('exam-document worker console logger', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['info', 'warn', 'error'] as const)('%s redacts PII and secrets', (level) => {
    const lines: string[] = [];
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0]));
    });
    consoleJsonLogger[level](
      {
        jobId: 'job-42',
        tenantId: 't-1',
        studentName: 'Asha Rao',
        guardian: { email: 'parent@example.org', phone: '+919800000001' },
        token: 'tok-secret',
      },
      'document generated',
    );
    expect(lines).toHaveLength(1);
    const out = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(out).toMatchObject({
      level,
      msg: 'document generated',
      jobId: 'job-42',
      tenantId: 't-1',
    });
    expect(lines[0]).not.toMatch(/Asha Rao|parent@example\.org|9800000001|tok-secret/);
    expect(out['studentName']).toBe('[Redacted]');
    expect(out['guardian']).toEqual({ email: '[Redacted]', phone: '[Redacted]' });
  });
});
