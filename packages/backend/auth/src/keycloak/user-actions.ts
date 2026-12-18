/**
 * X3 (D-UFG-06/07): Keycloak admin "user actions" used by the anonymous forgot-password endpoint
 * and by invite emails. Keycloak sends the mail itself (realm SMTP) through
 * `execute-actions-email`, so no reset token or link ever passes through the gateway.
 *
 * Config: KEYCLOAK_ADMIN_URL, KEYCLOAK_REALM (default `proctira`), KEYCLOAK_ADMIN_CLIENT_ID,
 * KEYCLOAK_ADMIN_CLIENT_SECRET: the same names as the tenant package's
 * `loadKeycloakAdminConfig` (a service-account client holding realm-management
 * `view-users` + `manage-users`).
 *
 * Privacy: emails, user ids and Keycloak response bodies are never logged or put in errors.
 * Errors carry an HTTP status only.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lifespan of the set-password / reset link (seconds). */
export const USER_ACTION_LINK_LIFESPAN_SECONDS = 1800;

export interface KeycloakUserActionsConfig {
  /** Keycloak base URL, e.g. http://keycloak:8080 */
  baseUrl: string;
  realm: string;
  clientId: string;
  clientSecret: string;
}

/** Reads KEYCLOAK_ADMIN_URL / KEYCLOAK_REALM / KEYCLOAK_ADMIN_CLIENT_ID / _SECRET. */
export function loadKeycloakUserActionsConfig(
  env: Record<string, string | undefined> = process.env,
): KeycloakUserActionsConfig | undefined {
  const baseUrl = env['KEYCLOAK_ADMIN_URL']?.trim();
  const clientId = env['KEYCLOAK_ADMIN_CLIENT_ID']?.trim();
  const clientSecret = env['KEYCLOAK_ADMIN_CLIENT_SECRET'];
  if (!baseUrl || !clientId || !clientSecret) return undefined;
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    realm: env['KEYCLOAK_REALM']?.trim() || 'proctira',
    clientId,
    clientSecret,
  };
}

export type UserActionsFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<{
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

export interface KeycloakRealmUser {
  id: string;
  email?: string;
  enabled?: boolean;
  attributes?: Record<string, string[]>;
}

/** A Keycloak admin call failed; the message carries the operation and status only. */
export class KeycloakUserActionError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
  ) {
    super(`Keycloak ${operation} failed (HTTP ${status})`);
    this.name = 'KeycloakUserActionError';
  }
}

export class KeycloakUserActions {
  constructor(
    private readonly config: KeycloakUserActionsConfig,
    private readonly fetchImpl: UserActionsFetch = fetch as unknown as UserActionsFetch,
  ) {}

  private get usersUrl(): string {
    return `${this.config.baseUrl}/admin/realms/${encodeURIComponent(this.config.realm)}/users`;
  }

  /** client_credentials token for the service-account client. */
  async serviceToken(): Promise<string> {
    const res = await this.fetchImpl(
      `${this.config.baseUrl}/realms/${encodeURIComponent(this.config.realm)}/protocol/openid-connect/token`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          client_id: this.config.clientId,
          client_secret: this.config.clientSecret,
        }).toString(),
      },
    );
    const body = (res.ok ? await res.json() : {}) as { access_token?: unknown };
    if (typeof body.access_token !== 'string' || !body.access_token) {
      throw new KeycloakUserActionError('service token', res.status);
    }
    return body.access_token;
  }

  private async headers(): Promise<Record<string, string>> {
    return {
      authorization: `Bearer ${await this.serviceToken()}`,
      'content-type': 'application/json',
    };
  }

  /** Realm users whose email equals `email` exactly (with attributes). */
  async findUsersByEmail(email: string): Promise<KeycloakRealmUser[]> {
    const url = `${this.usersUrl}?${new URLSearchParams({
      email,
      exact: 'true',
      briefRepresentation: 'false',
    }).toString()}`;
    const res = await this.fetchImpl(url, { method: 'GET', headers: await this.headers() });
    if (!res.ok) throw new KeycloakUserActionError('user lookup', res.status);
    const rows = (await res.json()) as unknown;
    if (!Array.isArray(rows)) return [];
    const wanted = email.trim().toLowerCase();
    return rows.filter(
      (row): row is KeycloakRealmUser =>
        typeof (row as KeycloakRealmUser | null)?.id === 'string' &&
        String((row as KeycloakRealmUser).email ?? '').toLowerCase() === wanted,
    );
  }

  /**
   * Create an enabled user bound to `tenantId` with required action UPDATE_PASSWORD, no
   * credentials and no roles. 409 (already exists) re-reads by email and returns the user only
   * when it is bound to the same tenant.
   */
  async createUser(input: {
    email: string;
    firstName?: string;
    tenantId: string;
  }): Promise<string> {
    const res = await this.fetchImpl(this.usersUrl, {
      method: 'POST',
      headers: await this.headers(),
      body: JSON.stringify({
        username: input.email,
        email: input.email,
        ...(input.firstName ? { firstName: input.firstName } : {}),
        enabled: true,
        emailVerified: false,
        attributes: { tenant_id: [input.tenantId] },
        requiredActions: ['UPDATE_PASSWORD'],
      }),
    });
    if (res.status === 201) {
      const id = (res.headers.get('location') ?? '').split('/').pop();
      if (!id) throw new KeycloakUserActionError('user create (no id)', res.status);
      return id;
    }
    if (res.status === 409) {
      const existing = await this.findUsersByEmail(input.email);
      const match = existing.length === 1 ? existing[0] : undefined;
      if (match && isBoundToTenant(match, input.tenantId)) return match.id;
    }
    throw new KeycloakUserActionError('user create', res.status);
  }

  /** Keycloak emails the user a link to perform `actions` (valid `lifespanSeconds`). */
  async sendActionsEmail(
    userId: string,
    actions: string[] = ['UPDATE_PASSWORD'],
    lifespanSeconds = USER_ACTION_LINK_LIFESPAN_SECONDS,
  ): Promise<void> {
    const url = `${this.usersUrl}/${encodeURIComponent(userId)}/execute-actions-email?lifespan=${Math.max(
      60,
      Math.trunc(lifespanSeconds),
    )}`;
    const res = await this.fetchImpl(url, {
      method: 'PUT',
      headers: await this.headers(),
      body: JSON.stringify(actions),
    });
    if (res.status !== 204 && !res.ok)
      throw new KeycloakUserActionError('actions email', res.status);
  }
}

/** True when the realm user's `tenant_id` attribute contains `tenantId`. */
export function isBoundToTenant(user: KeycloakRealmUser, tenantId: string): boolean {
  return Boolean(user.attributes?.['tenant_id']?.includes(tenantId));
}

export type PasswordResetOutcome =
  'sent' | 'tenant_unresolved' | 'no_match' | 'ambiguous' | 'disabled' | 'other_tenant';

/**
 * D-UFG-06: email a Keycloak reset link only when exactly one enabled realm user has this email
 * and it belongs to the request's (UUID) tenant. Every other case sends nothing. The outcome is
 * for logs/tests only and must never reach the HTTP answer.
 */
export class KeycloakPasswordReset {
  constructor(
    private readonly options: {
      actions: Pick<KeycloakUserActions, 'findUsersByEmail' | 'sendActionsEmail'>;
      /** Tenant hint (slug or id from the tenant host) -> active tenant UUID, else null. */
      resolveTenant: (hint: string) => Promise<string | null>;
    },
  ) {}

  async request(tenantHint: string, email: string): Promise<PasswordResetOutcome> {
    const tenantId = await this.options.resolveTenant(tenantHint);
    // Platform principals and anything that is not a tenant UUID never get a reset here.
    if (!tenantId || !UUID.test(tenantId)) return 'tenant_unresolved';
    const users = await this.options.actions.findUsersByEmail(email);
    if (users.length === 0) return 'no_match';
    if (users.length > 1) return 'ambiguous';
    const user = users[0]!;
    if (!isBoundToTenant(user, tenantId)) return 'other_tenant';
    if (user.enabled !== true) return 'disabled';
    await this.options.actions.sendActionsEmail(user.id, ['UPDATE_PASSWORD']);
    return 'sent';
  }
}
