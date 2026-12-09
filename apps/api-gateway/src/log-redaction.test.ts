import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import {
  gatewayLoggerOptions,
  redactedRequestSerializer,
  redactUrlQuerySecrets,
  scrubQueryValues,
} from './log-redaction.js';

describe('access-log redaction (PRC-L344)', () => {
  it('redacts download tokens from logged URLs', () => {
    const out = redactUrlQuerySecrets('/api/v1/scholarships/document-downloads?token=abc.def');
    expect(out).toBe('/api/v1/scholarships/document-downloads?token=[Redacted]');
    expect(out).not.toContain('abc.def');
  });

  it('PRC-M331: redacts applicant DOB from status lookup URLs', () => {
    const out = redactUrlQuerySecrets('/api/v1/registrations/REG-ABCDEFGH/status?dob=2014-01-02');
    expect(out).not.toContain('2014-01-02');
    expect(out).toContain('[Redacted]');
  });

  it('AIT-T10-007: keeps the path and the query keys only', () => {
    expect(redactUrlQuerySecrets('/api/v1/fees/invoices?page=2')).toBe(
      '/api/v1/fees/invoices?page=[Redacted]',
    );
    expect(redactUrlQuerySecrets('/health')).toBe('/health');
  });

  it('serializer never emits the raw token', () => {
    const logged = redactedRequestSerializer({
      method: 'GET',
      url: '/api/v1/scholarships/document-downloads?token=secret-value&x=1',
      hostname: 'h',
      ip: '10.0.0.1',
    });
    expect(JSON.stringify(logged)).not.toContain('secret-value');
    expect(logged.url).toContain('x=[Redacted]');
  });
});

describe('gateway logger redacts personal data (prod-readiness Track 3)', () => {
  function sink(): { stream: Writable; text: () => string } {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    return { stream, text: () => chunks.join('') };
  }

  it('is disabled in tests, as before', () => {
    expect(gatewayLoggerOptions('test')).toBe(false);
  });

  it('a handler that logs {email, phone} writes neither value', async () => {
    const options = gatewayLoggerOptions('production', 'info');
    expect(options).not.toBe(false);
    const s = sink();
    const app = Fastify({ logger: { ...(options as object), stream: s.stream } });
    app.post('/api/v1/parents/lookup', async (request) => {
      const body = request.body as { email: string; phone: string };
      request.log.info({ email: body.email, phone: body.phone }, 'guardian lookup');
      request.log.info({ guardian: { email: body.email, mobile: body.phone } }, 'nested');
      return { ok: true };
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/parents/lookup?token=cap-token-1',
      payload: { email: 'parent.one@example.org', phone: '+919811122233' },
    });
    await app.close();
    expect(res.statusCode).toBe(200);
    const text = s.text();
    expect(text).toContain('guardian lookup');
    expect(text).toContain('[Redacted]');
    expect(text).not.toContain('parent.one@example.org');
    expect(text).not.toContain('9811122233');
    // PRC-L344 serializer still applies to the access log.
    expect(text).toContain('/api/v1/parents/lookup');
    expect(text).not.toContain('cap-token-1');
  });
  it('review B-2: search terms and personal-data query values never reach the access log', async () => {
    const options = gatewayLoggerOptions('production', 'info');
    const s = sink();
    const app = Fastify({ logger: { ...(options as object), stream: s.stream } });
    app.get('/api/v1/students', async () => ({ ok: true }));
    app.get('/api/v1/students/search', async () => ({ ok: true }));
    app.get('/api/v1/staff', async () => ({ ok: true }));
    const urls = [
      '/api/v1/students?search=Asha%20Rao&page=2',
      '/api/v1/students/search?q=123412341234',
      '/api/v1/staff?email=teacher.two%40example.org&phone=9822233344&name=Ravi',
    ];
    for (const url of urls) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
    }
    await app.close();
    const text = s.text();
    expect(text).toContain('/api/v1/students/search');
    // AIT-T10-007: keys stay for operations; no value is logged.
    expect(text).toContain('page=[Redacted]');
    for (const value of ['Asha', '123412341234', 'teacher.two', '9822233344', 'Ravi']) {
      expect(text).not.toContain(value);
    }
  });

  it('AIT-T10-007: a query value under any key never reaches the log', async () => {
    const options = gatewayLoggerOptions('production', 'info');
    const s = sink();
    const app = Fastify({ logger: { ...(options as object), stream: s.stream } });
    app.get('/api/v1/admissions/merit-lists', async () => ({ ok: true }));
    // A handler that sends without returning the reply: Fastify warns with the raw URL.
    app.get('/api/v1/parent-portal/fees/payments', async (_request, reply) => {
      reply.send({ ok: true });
    });
    app.get('/api/v1/upstream', async (request) => {
      request.log.error(
        { target: 'http://localhost:3001/auth?studentLastName=CanaryTwo&pageSize=100' },
        'Upstream proxy request failed',
      );
      request.log.warn(new Error('fetch failed for /x?surname=CanaryThree'));
      return { ok: true };
    });
    for (const url of [
      '/api/v1/admissions/merit-lists?studentLastName=CanaryOne&pageSize=100',
      '/api/v1/parent-portal/fees/payments?term=CanaryFour&pageSize=100',
      '/api/v1/upstream',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
    }
    await app.close();
    const text = s.text();
    expect(text).toContain('/api/v1/admissions/merit-lists?studentLastName=[Redacted]');
    expect(text).toContain('Upstream proxy request failed');
    for (const value of ['CanaryOne', 'CanaryTwo', 'CanaryThree', 'CanaryFour']) {
      expect(text).not.toContain(value);
    }
  });

  it('AIT-T10-007: the "Reply was already sent" warning with an err object logs no query value', async () => {
    const options = gatewayLoggerOptions('production', 'info');
    const s = sink();
    const app = Fastify({ logger: { ...(options as object), stream: s.stream } });
    // Fastify (reply.js) logs warn({ err: FST_ERR_REP_ALREADY_SENT(url) }) with no message, so
    // pino takes err.message, which names the raw URL, as the msg.
    app.get('/api/v1/parent-portal/fees/plans', async (request) => {
      request.log.warn({
        err: new Error(
          `Reply was already sent, did you forget to "return reply" in "${request.url}" (GET)?`,
        ),
      });
      return { ok: true };
    });
    await app.inject({ method: 'GET', url: '/api/v1/parent-portal/fees/plans?search=CanaryFive' });
    await app.close();
    const text = s.text();
    expect(text).toContain('Reply was already sent');
    expect(text).not.toContain('CanaryFive');
  });
  it('scrubQueryValues leaves prose question marks alone', () => {
    expect(scrubQueryValues('did you forget to "return reply" in "/a?x=1&y=2" (GET) route?')).toBe(
      'did you forget to "return reply" in "/a?x=[Redacted]&y=[Redacted]" (GET) route?',
    );
    expect(scrubQueryValues('no url here?')).toBe('no url here?');
  });
});
