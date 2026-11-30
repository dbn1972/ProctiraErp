import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetContactRateLimitForTests } from '@/lib/contact-rate-limit';
import { POST } from './route';

const valid = {
  name: 'Asha Rao',
  email: 'asha@example.org',
  organization: 'Example School',
  message: 'We would like a product demo please.',
};

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request('http://proctira.test/api/contact', {
    method: 'POST',
    headers: {
      host: 'proctira.test',
      'content-type': 'application/json',
      'x-forwarded-for': '203.0.113.10',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/contact', () => {
  beforeEach(() => {
    resetContactRateLimitForTests();
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    delete process.env.CONTACT_WEBHOOK_URL;
  });

  it('accepts a same-origin JSON submission once the CRM accepted it', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    process.env.CONTACT_WEBHOOK_URL = 'https://crm.example/hook';
    try {
      const res = await POST(
        post(valid, { origin: 'http://proctira.test', 'sec-fetch-site': 'same-origin' }),
      );
      expect(res.status).toBe(202);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('returns 503 with a fallback address when no sink is configured (PRC-M049)', async () => {
    const res = await POST(post(valid, { 'x-forwarded-for': '203.0.113.90' }));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false,
      forwarded: false,
      fallbackEmail: 'hello@proctira.org',
    });
  });

  it('retries a failing webhook and succeeds when it recovers (PRC-M049)', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValueOnce(new Response('{}', { status: 200 }));
    process.env.CONTACT_WEBHOOK_URL = 'https://crm.example/hook';
    try {
      const res = await POST(post(valid, { 'x-forwarded-for': '203.0.113.91' }));
      expect(res.status).toBe(202);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('tells the visitor it failed when the webhook stays down (PRC-M049)', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('', { status: 503 }));
    process.env.CONTACT_WEBHOOK_URL = 'https://crm.example/hook';
    try {
      const res = await POST(post(valid, { 'x-forwarded-for': '203.0.113.92' }));
      expect(res.status).toBe(503);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('never logs the raw name, email or organisation (PRC-M050)', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('', { status: 400 }));
    process.env.CONTACT_WEBHOOK_URL = 'https://crm.example/hook';
    try {
      await POST(post(valid, { 'x-forwarded-for': '203.0.113.93' }));
      const logged = JSON.stringify([...info.mock.calls, ...warn.mock.calls]);
      expect(logged).not.toContain(valid.email);
      expect(logged).not.toContain(valid.name);
      expect(logged).not.toContain(valid.organization);
      expect(logged).not.toContain(valid.message);
      expect(logged).toContain('@example.org');
      expect(logged).toContain('requestId');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects a cross-origin POST with 403', async () => {
    const res = await POST(post(valid, { origin: 'https://evil.example' }));
    expect(res.status).toBe(403);
    const res2 = await POST(post(valid, { 'sec-fetch-site': 'cross-site' }));
    expect(res2.status).toBe(403);
  });

  it('rejects non-JSON content types with 415', async () => {
    const res = await POST(post('name=x', { 'content-type': 'application/x-www-form-urlencoded' }));
    expect(res.status).toBe(415);
  });

  it('rejects a 1MB body with 413 (Content-Length and streamed)', async () => {
    const big = JSON.stringify({ ...valid, message: 'x'.repeat(1024 * 1024) });
    const res = await POST(post(big, { 'content-length': String(big.length) }));
    expect(res.status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(big));
        controller.close();
      },
    });
    const chunked = new Request('http://proctira.test/api/contact', {
      method: 'POST',
      headers: { host: 'proctira.test', 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' });
    expect((await POST(chunked)).status).toBe(413);
  });

  it('does not forward to a non-https webhook in production', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    vi.stubEnv('NODE_ENV', 'production');
    process.env.CONTACT_WEBHOOK_URL = 'http://crm.internal/hook';
    try {
      const res = await POST(post(valid, { 'x-forwarded-for': '203.0.113.77' }));
      expect(res.status).toBe(503);
      expect(((await res.json()) as { forwarded: boolean }).forwarded).toBe(false);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      fetchSpy.mockRestore();
    }
  });

  it('forwards to an https webhook with redirect:"error"', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 200 }));
    process.env.CONTACT_WEBHOOK_URL = 'https://crm.example/hook';
    try {
      const res = await POST(post(valid, { 'x-forwarded-for': '203.0.113.78' }));
      expect(((await res.json()) as { forwarded: boolean }).forwarded).toBe(true);
      expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe('error');
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects the 6th request from one client within the window with 429 (PRC-L403)', async () => {
    const ip = '203.0.113.200';
    // The first 5 are allowed (no webhook configured → 503), the 6th is throttled.
    for (let i = 0; i < 5; i += 1) {
      const res = await POST(post(valid, { 'x-forwarded-for': ip }));
      expect(res.status).toBe(503);
    }
    const throttled = await POST(post(valid, { 'x-forwarded-for': ip }));
    expect(throttled.status).toBe(429);
    expect(((await throttled.json()) as { error: string }).error).toMatch(/too many/i);
  });

  // PRC-L216: a request with no client address used to share one 'unknown'
  // bucket, so one anonymous caller could throttle every other one.
  function postWithoutClientAddress(): Request {
    const req = post(valid);
    req.headers.delete('x-forwarded-for');
    return req;
  }
  it('refuses a production request without a client address with 400 (PRC-L216)', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const res = await POST(postWithoutClientAddress());
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'client address unavailable' });
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('does not put address-less requests in one shared bucket outside production (PRC-L216)', async () => {
    for (let i = 0; i < 6; i += 1) {
      const res = await POST(postWithoutClientAddress());
      expect(res.status).toBe(503);
    }
  });
  it('rejects a syntactically invalid JSON body with 400 (PRC-L403)', async () => {
    const res = await POST(post('{ not json', { 'x-forwarded-for': '203.0.113.201' }));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/invalid json/i);
  });

  it('rejects a payload that fails field validation with 400 and field errors (PRC-L403)', async () => {
    const res = await POST(
      post(
        { name: '', email: 'not-an-email', organization: '', message: 'hi' },
        { 'x-forwarded-for': '203.0.113.202' },
      ),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: string; errors: Record<string, string> };
    expect(json.errors).toBeTruthy();
    expect(Object.keys(json.errors).length).toBeGreaterThan(0);
  });
});
