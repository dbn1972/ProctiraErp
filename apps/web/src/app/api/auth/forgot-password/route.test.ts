/**
 * @vitest-environment node
 *
 * X3 (D-UFG-06): the web forgot-password BFF calls the gateway's anonymous
 * `POST /api/v1/auth/forgot-password` with `{ email, tenant }` (tenant from the Host, never from a
 * client header). A gateway without the route (404/405/501/502) falls back to the legacy
 * auth-service path. The browser always gets 200 `{ success: true }` (non-enumerating).
 */
import { verifiedForwardedClientIp } from '@proctira/common/client-ip-forwarding';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';

const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('AUTH_SERVICE_URL', 'http://auth.internal');
  vi.stubEnv('GATEWAY_URL', 'http://gateway.internal');
  vi.stubEnv('TENANT_BASE_DOMAIN', 'proctira.io');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function req(body: unknown, host = 'sunrise.proctira.io', extra: Record<string, string> = {}) {
  return new Request(`https://${host}/api/auth/forgot-password`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', host, ...extra },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const accepted = () =>
  new Response(JSON.stringify({ accepted: true }), {
    status: 202,
    headers: { 'content-type': 'application/json' },
  });

describe('POST /api/auth/forgot-password (X3)', () => {
  it('calls the gateway route with the Host tenant and answers 200 { success: true }', async () => {
    fetchMock.mockResolvedValueOnce(accepted());
    const res = await POST(req({ email: 'parent.one@school.test' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe('http://gateway.internal/api/v1/auth/forgot-password');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      email: 'parent.one@school.test',
      tenant: 'sunrise',
    });
  });

  it('a client X-Tenant-ID is ignored: the tenant comes from the Host', async () => {
    fetchMock.mockResolvedValueOnce(accepted());
    await POST(req({ email: 'a@school.test' }, 'sunrise.proctira.io', { 'x-tenant-id': 'evil' }));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)).tenant).toBe('sunrise');
  });

  it.each([404, 405, 501, 502])(
    'a gateway without the route (%s) falls back to the legacy auth-service path',
    async (status) => {
      fetchMock.mockResolvedValueOnce(new Response('', { status }));
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 200 }));
      const res = await POST(req({ email: 'a@school.test' }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ success: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(String(fetchMock.mock.calls[1]![0])).toBe('http://auth.internal/auth/forgot-password');
    },
  );

  it('B1: a gateway 429 (per-IP limit) is passed on as 429 with Retry-After, the same for any address', async () => {
    const limited = () => new Response('{}', { status: 429, headers: { 'retry-after': '840' } });
    fetchMock.mockResolvedValueOnce(limited()).mockResolvedValueOnce(limited());
    const known = await POST(req({ email: 'parent.one@school.test' }));
    const unknown = await POST(req({ email: 'nobody@school.test' }));
    expect(known.status).toBe(429);
    expect(known.headers.get('retry-after')).toBe('840');
    expect(await known.text()).toBe(await unknown.text());
    expect(unknown.status).toBe(429);
    // No legacy fallback on a 429.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['gateway 503', () => fetchMock.mockResolvedValueOnce(new Response('{}', { status: 503 }))],
    ['network error', () => fetchMock.mockRejectedValueOnce(new Error('ECONNREFUSED'))],
  ])('%s: still 200 { success: true } with no fallback', async (_name, arrange) => {
    arrange();
    const res = await POST(req({ email: 'a@school.test' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe('B1: signed browser IP for the gateway per-IP limit', () => {
    const KEY = 'k'.repeat(64);
    const sentHeaders = () => new Headers(fetchMock.mock.calls[0]![1]?.headers);
    it('forwards the nearest-proxy browser IP, signed so the gateway can verify it', async () => {
      vi.stubEnv('BFF_CLIENT_IP_HMAC_KEY', KEY);
      fetchMock.mockResolvedValueOnce(accepted());
      await POST(
        req({ email: 'a@school.test' }, 'sunrise.proctira.io', {
          'x-forwarded-for': '203.0.113.66, 198.51.100.7',
        }),
      );
      const headers = sentHeaders();
      // The client-supplied left entry is ignored; the proxy-appended right entry is used.
      expect(headers.get('x-proctira-client-ip')).toBe('198.51.100.7');
      expect(
        verifiedForwardedClientIp(KEY, {
          'x-proctira-client-ip': headers.get('x-proctira-client-ip') ?? undefined,
          'x-proctira-client-ip-sig': headers.get('x-proctira-client-ip-sig') ?? undefined,
        }),
      ).toBe('198.51.100.7');
    });
    it('two browsers get two different signed IPs', async () => {
      vi.stubEnv('BFF_CLIENT_IP_HMAC_KEY', KEY);
      fetchMock.mockResolvedValue(accepted());
      await POST(
        req({ email: 'a@school.test' }, 'sunrise.proctira.io', { 'x-real-ip': '198.51.100.1' }),
      );
      await POST(
        req({ email: 'b@school.test' }, 'sunrise.proctira.io', { 'x-real-ip': '198.51.100.2' }),
      );
      const ips = fetchMock.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get('x-proctira-client-ip'),
      );
      expect(ips).toEqual(['198.51.100.1', '198.51.100.2']);
    });
    it('without the key nothing is forwarded', async () => {
      fetchMock.mockResolvedValueOnce(accepted());
      await POST(
        req({ email: 'a@school.test' }, 'sunrise.proctira.io', { 'x-real-ip': '198.51.100.1' }),
      );
      expect(sentHeaders().get('x-proctira-client-ip')).toBeNull();
      expect(sentHeaders().get('x-proctira-client-ip-sig')).toBeNull();
    });
  });
  it('missing email is 400 and nothing is called', async () => {
    const res = await POST(req({}));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('an unresolved tenant host is 400 and nothing is called', async () => {
    const res = await POST(req({ email: 'a@school.test' }, 'localhost:3201'));
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
