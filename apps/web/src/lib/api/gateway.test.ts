/**
 * Tests for the gateway client.
 *
 * Validates the contract that every outbound request carries the tenant
 * identifier resolved from the session, satisfying the multi-tenant
 * isolation requirement (Task 27.5 implementation guidance).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockTenantId = '11111111-1111-1111-1111-111111111111';
const mockAccessToken = 'eyJ.access.token';
const mockGet = vi.fn<(...args: [string]) => { value: string } | undefined>();
const mockHeaderGet = vi.fn<(...args: [string]) => string | null>();

vi.mock('next/headers', () => ({
  cookies: () => ({ get: mockGet }),
  headers: () => ({ get: mockHeaderGet }),
}));

vi.mock('@/lib/auth', () => ({
  AUTH_COOKIES: {
    ACCESS_TOKEN: 'access_token',
    REFRESH_TOKEN: 'refresh_token',
    SESSION_ID: 'session_id',
  },
  decodeTokenPayload: () => ({
    sub: 'user-1',
    tenantId: mockTenantId,
    email: 'admin@example.org',
    roles: [],
    iat: 1,
    exp: 9999999999,
  }),
}));
// PRC-L265: gateway.ts reads the tenant from the verified token claims.
vi.mock('@/lib/auth/verified-token', () => ({
  readSessionToken: async () => ({ sub: 'user-1', tenantId: mockTenantId, exp: 9999999999 }),
  tenantIdFromClaims: (claims: { tenantId?: string } | null) => claims?.tenantId ?? null,
}));

const fetchMock = vi.fn<(...args: [string, RequestInit?]) => Promise<Response>>();
vi.stubGlobal('fetch', fetchMock);

beforeEach(() => {
  mockGet.mockReturnValue({ value: mockAccessToken });
  mockHeaderGet.mockReturnValue(null);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('gatewayFetch', () => {
  it('forwards X-Tenant-ID and Authorization headers', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const { gatewayFetch } = await import('./gateway');
    const result = await gatewayFetch<{ ok: boolean }>('/students');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0]!;
    const headers = (call[1]?.headers as Headers) ?? new Headers();
    expect(headers.get('X-Tenant-ID')).toBe(mockTenantId);
    expect(headers.get('Authorization')).toBe(`Bearer ${mockAccessToken}`);
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({ ok: true });
  });

  it('throws GatewayError on a non-2xx response when throwOnError is default', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ code: 'NOT_FOUND', message: 'Missing' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const { gatewayFetch, GatewayError } = await import('./gateway');
    await expect(gatewayFetch('/students/missing-id')).rejects.toBeInstanceOf(GatewayError);
  });

  it('returns structured error payload when throwOnError is false', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ code: 'VALIDATION_ERROR', message: 'Bad input' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const { gatewayFetch } = await import('./gateway');
    const result = await gatewayFetch('/students', { throwOnError: false });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('VALIDATION_ERROR');
  });

  it('returns the response correlation id on a non-2xx response (D1b)', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ code: 'INTERNAL_ERROR', message: 'boom' }), {
        status: 500,
        headers: {
          'content-type': 'application/json',
          'x-correlation-id': '2ee7694a-4534-4ad0-a4bf-44cc3f17b9d7',
        },
      }),
    );
    const { gatewayFetch } = await import('./gateway');
    const result = await gatewayFetch('/students', { throwOnError: false });
    expect(result.ok).toBe(false);
    expect(result.correlationId).toBe('2ee7694a-4534-4ad0-a4bf-44cc3f17b9d7');
  });

  it('puts the response correlation id on a thrown GatewayError (T-D3)', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ code: 'FORBIDDEN', message: 'denied' }), {
        status: 403,
        headers: {
          'content-type': 'application/json',
          'x-request-id': 'req-7f3c2a91',
        },
      }),
    );
    const { gatewayFetch, GatewayError } = await import('./gateway');
    const error = await gatewayFetch('/transport/vehicles', { method: 'POST' }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(GatewayError);
    expect((error as { correlationId?: string }).correlationId).toBe('req-7f3c2a91');
  });
  it('turns revalidate 0 into cache no-store so the Data Cache cannot serve a stale plan', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const { gatewayFetch } = await import('./gateway');
    await gatewayFetch('/lms/pal/students/stu/plan', {
      throwOnError: false,
      next: { revalidate: 0 },
    });

    const call = fetchMock.mock.calls[0]!;
    expect(call[1]?.cache).toBe('no-store');
    expect(call[1]).not.toHaveProperty('next');
  });

  it('PRC-L266: an authenticated read with revalidate 30/60 is no-store (no shared Data Cache)', async () => {
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const { gatewayFetch } = await import('./gateway');
    await gatewayFetch('/institutions', { throwOnError: false, next: { revalidate: 30 } });
    await gatewayFetch('/staff', { throwOnError: false, next: { revalidate: 60 } });
    for (const call of fetchMock.mock.calls) {
      expect(call[1]?.cache).toBe('no-store');
      expect(call[1]).not.toHaveProperty('next');
    }
  });

  it('PRC-L266: an anonymous read keeps its revalidate window', async () => {
    mockGet.mockReturnValue(undefined);
    mockHeaderGet.mockImplementation((name: string) =>
      name === 'x-tenant-id' ? mockTenantId : null,
    );
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const { gatewayFetch } = await import('./gateway');
    await gatewayFetch('/public/roles', { throwOnError: false, next: { revalidate: 60 } });
    const call = fetchMock.mock.calls[0]!;
    expect(call[1]?.cache).toBeUndefined();
    expect((call[1] as { next?: unknown }).next).toEqual({ revalidate: 60 });
  });

  it('encodes JSON body and content type when given json option', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ id: 'abc' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      }),
    );

    const { gatewayFetch } = await import('./gateway');
    await gatewayFetch('/students', {
      method: 'POST',
      json: { firstName: 'Aisha' },
    });

    const call = fetchMock.mock.calls[0]!;
    const headers = (call[1]?.headers as Headers) ?? new Headers();
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(call[1]?.body).toBe(JSON.stringify({ firstName: 'Aisha' }));
  });
});
// PRC-M489: negative / auth-fallback paths.
describe('gatewayFetch auth fallbacks and failures (PRC-M489)', () => {
  it('omits Authorization and falls back to the middleware tenant header when no session', async () => {
    mockGet.mockReturnValue(undefined);
    mockHeaderGet.mockImplementation((name: string) =>
      name === 'x-tenant-id' ? 'tenant-from-header' : null,
    );
    fetchMock.mockResolvedValueOnce(
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    const { gatewayFetch } = await import('./gateway');
    await gatewayFetch('/students');
    const headers = fetchMock.mock.calls[0]![1]!.headers as Headers;
    expect(headers.get('Authorization')).toBeNull();
    expect(headers.get('X-Tenant-ID')).toBe('tenant-from-header');
  });
  it('refuses (sends nothing) when neither a verified cookie nor a host tenant is present (PRC-L265)', async () => {
    mockGet.mockReturnValue(undefined);
    const { gatewayFetch } = await import('./gateway');
    const res = await gatewayFetch('/students', { throwOnError: false });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: false, status: 401, error: { code: 'TENANT_UNRESOLVED' } });
  });
  it('maps a network failure to NETWORK_ERROR (throwing and non-throwing)', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
    const { gatewayFetch, GatewayError } = await import('./gateway');
    await expect(gatewayFetch('/students')).rejects.toBeInstanceOf(GatewayError);
    const res = await gatewayFetch('/students', { throwOnError: false });
    expect(res).toMatchObject({ ok: false, status: 0, error: { code: 'NETWORK_ERROR' } });
  });
  it('401 with a non-JSON body yields GATEWAY_ERROR rather than data', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('nope', { status: 401, statusText: 'Unauthorized' }),
    );
    const { gatewayFetch } = await import('./gateway');
    const res = await gatewayFetch('/students', { throwOnError: false });
    expect(res).toMatchObject({
      ok: false,
      status: 401,
      data: null,
      error: { code: 'GATEWAY_ERROR' },
    });
  });
});
