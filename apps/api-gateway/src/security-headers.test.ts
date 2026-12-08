/**
 * AIT-T09-001 (PR A T2.1): the gateway sends `X-Content-Type-Options: nosniff`
 * on every response and HSTS in production, the same baseline as the web app
 * (apps/web/security-headers.mjs).
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { GATEWAY_HSTS_VALUE, registerBaselineSecurityHeaders } from './security-headers.js';

let app: FastifyInstance | undefined;

async function build(production: boolean): Promise<FastifyInstance> {
  const instance = Fastify();
  registerBaselineSecurityHeaders(instance, { production });
  instance.get('/ok', async () => ({ ok: true }));
  instance.get('/boom', async () => {
    throw new Error('boom');
  });
  instance.get('/own-nosniff', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    return 'text';
  });
  instance.get('/powered', async (_request, reply) => {
    reply.header('X-Powered-By', 'Fastify');
    return { ok: true };
  });
  instance.register(async (child) => {
    child.get('/child', async () => ({ child: true }));
  });
  await instance.ready();
  app = instance;
  return instance;
}

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('registerBaselineSecurityHeaders', () => {
  it('sets nosniff on success, 404 and error responses', async () => {
    const a = await build(false);
    for (const url of ['/ok', '/missing', '/boom', '/child']) {
      const res = await a.inject({ method: 'GET', url });
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
    }
    expect((await a.inject({ method: 'GET', url: '/missing' })).statusCode).toBe(404);
    expect((await a.inject({ method: 'GET', url: '/boom' })).statusCode).toBe(500);
  });

  it('sends HSTS only in production', async () => {
    const dev = await build(false);
    expect((await dev.inject({ method: 'GET', url: '/ok' })).headers).not.toHaveProperty(
      'strict-transport-security',
    );
    await dev.close();
    const prod = await build(true);
    for (const url of ['/ok', '/missing', '/boom']) {
      const res = await prod.inject({ method: 'GET', url });
      expect(res.headers['strict-transport-security'], url).toBe(GATEWAY_HSTS_VALUE);
    }
    expect(GATEWAY_HSTS_VALUE).toBe('max-age=31536000; includeSubDomains');
  });

  it('does not duplicate a nosniff header a route already set', async () => {
    const a = await build(false);
    const res = await a.inject({ method: 'GET', url: '/own-nosniff' });
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.rawPayload.toString()).toBe('text');
  });

  it('removes X-Powered-By', async () => {
    const a = await build(true);
    const res = await a.inject({ method: 'GET', url: '/powered' });
    expect(res.headers).not.toHaveProperty('x-powered-by');
    expect(res.json()).toEqual({ ok: true });
  });
});
