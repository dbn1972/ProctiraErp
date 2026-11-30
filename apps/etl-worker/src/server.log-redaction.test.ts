/**
 * Prod-readiness Track 3: the etl-worker's Fastify logger never writes
 * personal data or credentials.
 */
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { etlWorkerLoggerOptions } from './server.js';

describe('etl-worker logger redaction', () => {
  it('a handler that logs PII and a token writes none of the values', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const app = Fastify({ logger: { ...etlWorkerLoggerOptions('info'), stream } });
    app.post('/pipelines/run', async (request) => {
      request.log.info(
        { row: { email: 'row.one@example.org', aadhaar: '123412341234' }, token: 'etl-tok-1' },
        'import row rejected',
      );
      return { ok: true };
    });
    const res = await app.inject({ method: 'POST', url: '/pipelines/run', payload: {} });
    await app.close();
    expect(res.statusCode).toBe(200);
    const text = chunks.join('');
    expect(text).toContain('import row rejected');
    expect(text).not.toContain('row.one@example.org');
    expect(text).not.toContain('123412341234');
    expect(text).not.toContain('etl-tok-1');
  });
});
