/**
 * X3 (D-UFG-06/07/08): Keycloak-sent account emails, composed for the gateway.
 *
 *  - `passwordReset`: the port behind anonymous `POST /api/v1/auth/forgot-password`. The tenant
 *    hint (slug or id the web BFF resolved from the tenant host) must name an `active` tenant in
 *    the tenant repository; the platform tenant and unknown/suspended tenants send nothing.
 *  - `inviteEmailSender`: invites create (or reuse, same tenant only) a tenant-bound realm user
 *    and Keycloak emails the set-password link.
 *    The invite answer does not wait for Keycloak (B2); outcomes are logged as codes.
 *  - `forgotPasswordThrottle`: the per-IP bucket, and the reset port's per tenant + hashed email
 *    cooldown and daily cap; shared through Redis (own key prefix) when the gateway has a Redis
 *    client.
 *  - `forgotPasswordClientIp` (B1): the IP the per-IP bucket counts. A browser IP forwarded by
 *    the web BFF is used only when its BFF_CLIENT_IP_HMAC_KEY signature verifies; otherwise
 *    `request.ip` (the TRUSTED_PROXY_CIDRS-aware socket address).
 *
 * Both email paths need KEYCLOAK_ADMIN_URL, KEYCLOAK_ADMIN_CLIENT_ID and
 * KEYCLOAK_ADMIN_CLIENT_SECRET; without them nothing is emailed (forgot-password still answers
 * 202, invites answer `emailSent: false`).
 */
import {
  KeycloakInviteEmailSender,
  KeycloakPasswordReset,
  KeycloakUserActions,
  loadKeycloakUserActionsConfig,
  MemoryPasswordThrottleState,
  RedisPasswordThrottleState,
  type InviteEmailSender,
  type PasswordThrottleState,
  type RedisLikeForPasswordThrottle,
  type UserActionsFetch,
} from '@proctira/backend-auth';
import {
  CLIENT_IP_FORWARD_KEY_ENV,
  verifiedForwardedClientIp,
} from '@proctira/common/client-ip-forwarding';

const TENANT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TenantRow = { id: string; status: string } | null;

/** Structural slice of the tenant repository (no gateway -> tenant type coupling). */
export interface AccountEmailTenantDirectory {
  findTenantById(id: string): Promise<TenantRow>;
  findTenantBySlug(slug: string): Promise<TenantRow>;
  findTenantBySlugExact?(slug: string): Promise<TenantRow>;
}

/** Tenant hint -> active tenant UUID, else null. Lookup errors resolve to null (send nothing). */
export function createAccountEmailTenantResolver(
  directory: AccountEmailTenantDirectory,
): (hint: string) => Promise<string | null> {
  return async (hint) => {
    try {
      const tenant = TENANT_UUID.test(hint)
        ? await directory.findTenantById(hint)
        : await (directory.findTenantBySlugExact?.(hint) ?? directory.findTenantBySlug(hint));
      return tenant && tenant.status === 'active' && TENANT_UUID.test(tenant.id) ? tenant.id : null;
    } catch {
      return null;
    }
  };
}

/** B1: the client IP for the forgot-password per-IP bucket (signed BFF IP, else request.ip). */
export function createForgotPasswordClientIp(
  env: Record<string, string | undefined>,
): (request: { ip: string; headers: Record<string, string | string[] | undefined> }) => string {
  const key = env[CLIENT_IP_FORWARD_KEY_ENV];
  return (request) => verifiedForwardedClientIp(key, request.headers) ?? request.ip;
}

export interface KeycloakAccountEmails {
  passwordReset?: KeycloakPasswordReset;
  inviteEmailSender?: InviteEmailSender;
  forgotPasswordThrottle: PasswordThrottleState;
  forgotPasswordClientIp: ReturnType<typeof createForgotPasswordClientIp>;
}

export function createKeycloakAccountEmails(options: {
  env?: Record<string, string | undefined>;
  tenantDirectory: AccountEmailTenantDirectory;
  redis?: RedisLikeForPasswordThrottle;
  fetchImpl?: UserActionsFetch;
  log?: { warn(msg: string): void; info?(obj: Record<string, unknown>, msg: string): void };
}): KeycloakAccountEmails {
  const env = options.env ?? process.env;
  const forgotPasswordThrottle: PasswordThrottleState = options.redis
    ? new RedisPasswordThrottleState(options.redis, 'auth:forgotpw:')
    : new MemoryPasswordThrottleState();
  const forgotPasswordClientIp = createForgotPasswordClientIp(env);
  const config = loadKeycloakUserActionsConfig(env);
  if (!config) {
    options.log?.warn(
      'KEYCLOAK_ADMIN_URL / KEYCLOAK_ADMIN_CLIENT_ID / KEYCLOAK_ADMIN_CLIENT_SECRET are not set; password-reset and invite emails are not sent (X3)',
    );
    return { forgotPasswordThrottle, forgotPasswordClientIp };
  }
  const actions = new KeycloakUserActions(config, options.fetchImpl);
  return {
    passwordReset: new KeycloakPasswordReset({
      actions,
      resolveTenant: createAccountEmailTenantResolver(options.tenantDirectory),
      // F4/F5/F6: cooldown + daily cap on the resolved tenant id and the hashed email.
      limits: forgotPasswordThrottle,
    }),
    // B2: the invite answer does not wait for Keycloak; the outcome is logged as a code only.
    inviteEmailSender: new KeycloakInviteEmailSender(actions, undefined, {
      onOutcome: (entry) => options.log?.info?.(entry, 'invite email processed (X3)'),
    }),
    forgotPasswordThrottle,
    forgotPasswordClientIp,
  };
}
