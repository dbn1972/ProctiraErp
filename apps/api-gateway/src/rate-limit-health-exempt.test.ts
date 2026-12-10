/**
 * AIT-T08-002 — with the rate-limit Redis store down, the health probes still
 * answer: /health/live 200 and /health/ready 503 (redis down). API routes stay
 * fail-closed (the limiter keeps `skipOnError: false`).
 *
 * A minimal in-process RESP server stands in for Redis while the gateway boots
 * and is then shut down, which is the outage the t08 chaos case reproduces.
 */
import { createServer, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp, isRateLimitExemptPath } from './app.js';
import type { GatewayConfig } from './config.js';

delete process.env['DATABASE_URL'];

function createTestConfig(): GatewayConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    env: 'test',
    rateLimiting: { windowMs: 60000, maxRequests: 1000 },
    cors: {
      origins: ['http://localhost:3000'],
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      credentials: true,
    },
    jwt: {
      secret: 'test-secret-key-for-testing-only',
      issuer: 'proctira-test',
      audience: 'proctira-test-api',
      accessTokenExpiresIn: '15m',
    },
    tenant: { baseDomain: 'proctira.org', headerName: 'x-tenant-id' },
    services: {
      auth: { prefix: '/auth', target: 'http://127.0.0.1:1', healthCheck: '/health' },
    },
  };
}

function bulk(value: string): string {
  return `$${Buffer.byteLength(value)}\r\n${value}\r\n`;
}

/** Answers the handful of commands the gateway sends while booting. */
function startFakeRedis(): Promise<{ server: Server; sockets: Set<Socket>; url: string }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    socket.on('data', (chunk) => {
      // Each RESP array starts with '*'; the command name is its first bulk string.
      for (const frame of chunk.toString('utf8').split('*').filter(Boolean)) {
        const parts = frame.split('\r\n');
        const command = (parts[2] ?? '').toUpperCase();
        if (command === 'PING') socket.write('+PONG\r\n');
        else if (command === 'INFO')
          socket.write(bulk('# Server\r\nredis_version:7.2.0\r\nloading:0\r\n'));
        else if (command === 'SUBSCRIBE') {
          const channel = parts[4] ?? '';
          socket.write(`*3\r\n${bulk('subscribe')}${bulk(channel)}:1\r\n`);
        } else if (command === 'GET') socket.write('$-1\r\n');
        else socket.write('+OK\r\n');
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, sockets, url: `redis://127.0.0.1:${port}` });
    });
  });
}

describe('isRateLimitExemptPath (AIT-T08-002)', () => {
  it('exempts only the liveness and readiness probes, with or without a query string', () => {
    expect(isRateLimitExemptPath('/health')).toBe(false);
    expect(isRateLimitExemptPath('/health/live')).toBe(true);
    expect(isRateLimitExemptPath('/health/ready?x=1')).toBe(true);
    expect(isRateLimitExemptPath('/health/live/extra')).toBe(false);
    expect(isRateLimitExemptPath('/api/v1/students')).toBe(false);
    expect(isRateLimitExemptPath('/api/v1/health/records')).toBe(false);
  });
});

describe('health probes during a rate-limit Redis outage (AIT-T08-002)', () => {
  let app: FastifyInstance;
  let fake: Awaited<ReturnType<typeof startFakeRedis>>;
  const previousRedisUrl = process.env['REDIS_URL'];

  beforeAll(async () => {
    fake = await startFakeRedis();
    process.env['REDIS_URL'] = fake.url;
    app = await buildApp({ config: createTestConfig() });
    await app.ready();
    // Outage: stop accepting connections and drop every open one.
    await new Promise<void>((resolve) => {
      fake.server.close(() => resolve());
      for (const socket of fake.sockets) socket.destroy();
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
  }, 30_000);

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    if (previousRedisUrl === undefined) delete process.env['REDIS_URL'];
    else process.env['REDIS_URL'] = previousRedisUrl;
  });

  it('/health/live stays 200', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/live' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'up' });
  });

  it('/health/ready answers 503 with redis down', async () => {
    const res = await app.inject({ method: 'GET', url: '/health/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().dependencies.redis).toBe('down');
  });

  it('an anonymous API route stays fail-closed (refused, never served without a limit)', async () => {
    // Public path: no JWT needed, so the request reaches the limiter; the
    // handler alone would answer 400 for the empty body.
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/password', payload: {} });
    expect(res.statusCode).toBeGreaterThanOrEqual(500);
  });
});
