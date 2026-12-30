/**
 * Tenant management API client + stub fixtures.
 *
 * Calls /tenants endpoints on the tenant-service via the gateway. When the
 * gateway is unavailable (developer running the admin console standalone)
 * we fall back to deterministic stub data so the screens still render.
 */
import { GATEWAY_UNREACHABLE_WRITE_ERROR, gatewayFetch, type GatewayResponse } from './gateway';
import { RESOURCE_ID_PATTERN, pathSegment, verbSegment } from './path-segment';

export type TenantStatus = 'provisioning' | 'active' | 'suspended' | 'decommissioning' | 'archived';

export interface Tenant {
  id: string;
  slug: string;
  name: string;
  status: TenantStatus;
  plan: string;
  region: string;
  createdAt: string;
  /** Null when the tenant service does not hold it (PRC-H005). */
  contactEmail: string | null;
  /** Number of active users; null when unknown — never a fabricated 0 (PRC-H005). */
  activeUsers: number | null;
  /** Latest entitlement summary. */
  entitlements: string[];
}

const STUB_TENANTS: Tenant[] = [
  {
    id: 'tnt_001',
    slug: 'ministry-edu',
    name: 'Ministry of Education',
    status: 'active',
    plan: 'enterprise',
    region: 'us-east-1',
    createdAt: '2024-01-15T08:00:00Z',
    contactEmail: 'admin@ministry-edu.gov',
    activeUsers: 12450,
    entitlements: ['core', 'analytics', 'sis', 'lms', 'finance'],
  },
  {
    id: 'tnt_002',
    slug: 'district-northwest',
    name: 'Northwest School District',
    status: 'active',
    plan: 'standard',
    region: 'us-west-2',
    createdAt: '2024-03-22T10:30:00Z',
    contactEmail: 'it@nwsd.edu',
    activeUsers: 3220,
    entitlements: ['core', 'sis', 'lms'],
  },
  {
    id: 'tnt_003',
    slug: 'pilot-school',
    name: 'Pilot Demonstration School',
    status: 'suspended',
    plan: 'pilot',
    region: 'eu-west-1',
    createdAt: '2024-08-01T09:15:00Z',
    contactEmail: 'pilot@example.org',
    activeUsers: 0,
    entitlements: ['core'],
  },
  {
    id: 'tnt_004',
    slug: 'evergreen-academy',
    name: 'Evergreen Academy',
    status: 'provisioning',
    plan: 'standard',
    region: 'us-east-1',
    createdAt: '2025-02-10T14:00:00Z',
    contactEmail: 'admin@evergreen.edu',
    activeUsers: 0,
    entitlements: ['core', 'sis'],
  },
];

export interface ListTenantsParams {
  status?: TenantStatus | 'all';
  search?: string;
  /** PRC-L527: request one server-side page (pageSize ≤ 100); omit for the full list. */
  page?: number;
  pageSize?: number;
}

/** Page envelope the gateway returns for a paged tenant list. */
export interface TenantListMeta {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
}

export const TENANT_LIST_PAGE_SIZE = 50;

/** List tenants. Falls back to stub data when gateway is unavailable. */
export async function listTenants(params: ListTenantsParams = {}): Promise<{
  tenants: Tenant[];
  source: 'gateway' | 'stub';
  meta?: TenantListMeta;
  /** Set when the gateway answered with an error (PRC-H005: show it, never a fabricated 0). */
  error?: string;
}> {
  const search = new URLSearchParams();
  if (params.status && params.status !== 'all') {
    search.set('status', params.status);
  }
  if (params.search) search.set('q', params.search);
  if (params.page !== undefined) {
    search.set('page', String(Math.max(1, Math.floor(params.page) || 1)));
    search.set(
      'pageSize',
      String(Math.min(100, Math.max(1, params.pageSize ?? TENANT_LIST_PAGE_SIZE))),
    );
  }
  const path = `/tenants${search.toString() ? `?${search.toString()}` : ''}`;
  const response = await gatewayFetch<{
    items?: Tenant[];
    data?: Tenant[];
    meta?: Partial<TenantListMeta>;
  }>(path);
  if (response.ok && response.data) {
    const items = response.data.items ?? response.data.data ?? [];
    const meta = response.data.meta;
    if (params.page !== undefined && typeof meta?.totalItems === 'number') {
      return {
        tenants: items,
        source: 'gateway',
        meta: {
          page: meta.page ?? params.page,
          pageSize: meta.pageSize ?? params.pageSize ?? TENANT_LIST_PAGE_SIZE,
          totalItems: meta.totalItems,
          totalPages: meta.totalPages ?? 1,
        },
      };
    }
    return { tenants: items, source: 'gateway' };
  }
  // Prefer live gateway: if the host responded, do not invent stub rows. A refusal or
  // failure is reported as an error so the screens never show a live-looking 0 (PRC-H005).
  if (response.status > 0) {
    return response.ok
      ? { tenants: [], source: 'gateway' }
      : { tenants: [], source: 'gateway', error: tenantReadError(response) };
  }

  const filtered = STUB_TENANTS.filter((tenant) => {
    if (params.status && params.status !== 'all' && tenant.status !== params.status) {
      return false;
    }
    if (params.search) {
      const q = params.search.toLowerCase();
      return tenant.name.toLowerCase().includes(q) || tenant.slug.toLowerCase().includes(q);
    }
    return true;
  });
  return { tenants: filtered, source: 'stub' };
}

/** Fetch a single tenant by id. Falls back to stub fixtures. */
export async function getTenant(
  id: string,
): Promise<{ tenant: Tenant | null; source: 'gateway' | 'stub'; error?: string }> {
  if (!RESOURCE_ID_PATTERN.test(id)) return { tenant: null, source: 'gateway' };
  const response = await gatewayFetch<Tenant>(`/tenants/${pathSegment(id)}`);
  if (response.ok && response.data) {
    return { tenant: response.data, source: 'gateway' };
  }
  if (response.status > 0) {
    // 404 is a real "not found"; any other failure is a read error (PRC-H005).
    return response.ok || response.status === 404
      ? { tenant: null, source: 'gateway' }
      : { tenant: null, source: 'gateway', error: tenantReadError(response) };
  }
  return {
    tenant: STUB_TENANTS.find((t) => t.id === id) ?? null,
    source: 'stub',
  };
}

/** Operator-facing message for a failed tenant read: HTTP status, error code and message. */
function tenantReadError(response: GatewayResponse<unknown>): string {
  const code = response.error?.code ?? 'GATEWAY_ERROR';
  const message = response.error?.message ?? 'Gateway request failed.';
  return `Tenant data could not be loaded (HTTP ${response.status} ${code}): ${message}`;
}

export interface CreateTenantInput {
  name: string;
  slug: string;
  /** The tenant's first admin signs in with this address (PRT-T09-1). */
  contactEmail: string;
  plan: string;
  region: string;
  adminFirstName: string;
  adminLastName: string;
  /** Temporary password; Keycloak makes the admin change it at first sign-in. */
  adminPassword: string;
}

export interface CreateTenantResult {
  ok: boolean;
  tenant?: Tenant;
  error?: string;
}

/** Provision a new tenant via the tenant-service. */
export async function createTenant(input: CreateTenantInput): Promise<CreateTenantResult> {
  // PRT-T09-1 / PRC-H099: the gateway provisions the tenant and its first admin together.
  const response = await gatewayFetch<Tenant>('/tenants', {
    method: 'POST',
    json: {
      name: input.name,
      slug: input.slug,
      plan: input.plan,
      region: input.region,
      admin: {
        firstName: input.adminFirstName,
        lastName: input.adminLastName,
        email: input.contactEmail,
        password: input.adminPassword,
      },
    },
  });
  if (response.ok && response.data) {
    return { ok: true, tenant: response.data };
  }
  // PRC-H002: never simulate tenant provisioning when the gateway is unreachable.
  if (response.status === 0) return { ok: false, error: GATEWAY_UNREACHABLE_WRITE_ERROR };
  return {
    ok: false,
    error: response.error?.message ?? 'Failed to provision tenant.',
  };
}

export const TENANT_LIFECYCLE_ACTIONS = [
  'suspend',
  'reactivate',
  'decommission',
  'offboard',
] as const;
export type TenantLifecycleAction = (typeof TENANT_LIFECYCLE_ACTIONS)[number];

/** Perform a tenant lifecycle action (suspend/reactivate/etc.). */
export async function tenantAction(
  id: string,
  action: TenantLifecycleAction,
  reason: string,
): Promise<{ ok: boolean; error?: string }> {
  const seg = pathSegment(id);
  const verb = verbSegment(action, TENANT_LIFECYCLE_ACTIONS);
  const path = verb === 'offboard' ? `/tenants/${seg}` : `/tenants/${seg}/${verb}`;
  const method = action === 'offboard' ? 'DELETE' : 'POST';

  const response = await gatewayFetch<unknown>(path, {
    method,
    json: { reason },
  });
  if (response.ok) return { ok: true };
  // PRC-H002: an unreachable gateway is a failed write, never a simulated success.
  if (response.status === 0) return { ok: false, error: GATEWAY_UNREACHABLE_WRITE_ERROR };
  return { ok: false, error: response.error?.message ?? 'Action failed.' };
}
