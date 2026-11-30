/**
 * Prod-readiness Track 3: personal data never reaches the log sink.
 */
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, DEFAULT_REDACT_PATHS } from './logger.js';
import { PII_FIELD_NAMES, PII_REDACT_PATHS, REDACTED, redactLogFields } from './pii-redaction.js';

function sink(): { stream: Writable; lines: () => Record<string, unknown>[]; text: () => string } {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk.toString());
      cb();
    },
  });
  const text = () => chunks.join('');
  return {
    stream,
    text,
    lines: () =>
      text()
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

/** A distinct, greppable value per field. */
const sample = (field: string) => `pii-${field}-value-7731`;

describe('PII redaction in pino loggers', () => {
  it('DEFAULT_REDACT_PATHS includes every PII path', () => {
    for (const path of PII_REDACT_PATHS) expect(DEFAULT_REDACT_PATHS).toContain(path);
    expect(new Set(DEFAULT_REDACT_PATHS).size).toBe(DEFAULT_REDACT_PATHS.length);
  });

  it.each(PII_FIELD_NAMES)('redacts %s at the top level, nested and in request bodies', (field) => {
    const s = sink();
    const log = createLogger({ destination: s.stream, pretty: false });
    log.info({ [field]: sample(field) }, 'top level');
    log.info({ student: { [field]: sample(field) } }, 'nested');
    log.info({ body: { guardian: { [field]: sample(field) } } }, 'body nested');
    log.info({ req: { body: { [field]: sample(field) } } }, 'req body');
    log.info({ req: { body: { student: { [field]: sample(field) } } } }, 'req body nested');
    expect(s.text()).not.toContain(sample(field));
    const [top, nested, bodyNested, reqBody, reqBodyNested] = s.lines();
    expect(top?.[field]).toBe(REDACTED);
    expect((nested?.['student'] as Record<string, unknown>)[field]).toBe(REDACTED);
    expect(
      ((bodyNested?.['body'] as Record<string, unknown>)['guardian'] as Record<string, unknown>)[
        field
      ],
    ).toBe(REDACTED);
    expect(
      ((reqBody?.['req'] as Record<string, unknown>)['body'] as Record<string, unknown>)[field],
    ).toBe(REDACTED);
    expect(
      (
        ((reqBodyNested?.['req'] as Record<string, unknown>)['body'] as Record<string, unknown>)[
          'student'
        ] as Record<string, unknown>
      )[field],
    ).toBe(REDACTED);
  });

  it('keeps non-PII fields and credentials still redacted', () => {
    const s = sink();
    const log = createLogger({ destination: s.stream, pretty: false });
    log.info({ studentId: 'stu-1', status: 'ok', password: 'hunter2-secret' }, 'mixed');
    const [line] = s.lines();
    expect(line?.['studentId']).toBe('stu-1');
    expect(line?.['status']).toBe('ok');
    expect(line?.['password']).toBe(REDACTED);
  });
});

describe('redactLogFields (console adapters)', () => {
  it('censors PII and credential keys at any depth and in arrays', () => {
    const input = {
      jobId: 'job-1',
      email: 'a@example.org',
      student: { firstName: 'Asha', marks: 91, guardians: [{ phone: '+919800000001' }] },
      token: 'tok-secret',
    };
    const out = redactLogFields(input);
    expect(out).toEqual({
      jobId: 'job-1',
      email: REDACTED,
      student: { firstName: REDACTED, marks: 91, guardians: [{ phone: REDACTED }] },
      token: REDACTED,
    });
    expect(JSON.stringify(out)).not.toMatch(/a@example\.org|Asha|9800000001|tok-secret/);
  });

  it('does not modify the input and survives cycles', () => {
    const input: Record<string, unknown> = { email: 'b@example.org' };
    input['self'] = input;
    const out = redactLogFields(input);
    expect(input['email']).toBe('b@example.org');
    expect(out['email']).toBe(REDACTED);
    expect(out['self']).toBe('[Circular]');
  });

  it('review N-4: an object referenced twice without a cycle is printed both times', () => {
    const shared = { classId: 'c-1', phone: '+919800000001' };
    const out = redactLogFields({ from: shared, to: shared, list: [shared, shared] });
    const expected = { classId: 'c-1', phone: REDACTED };
    expect(out['from']).toEqual(expected);
    expect(out['to']).toEqual(expected);
    expect(out['list']).toEqual([expected, expected]);
  });

  it('leaves non-plain values (Error, Date) untouched', () => {
    const err = new Error('boom');
    const when = new Date(0);
    const out = redactLogFields({ err, when });
    expect(out['err']).toBe(err);
    expect(out['when']).toBe(when);
  });
});
