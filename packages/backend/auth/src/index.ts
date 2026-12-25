/**
 * @proctira/backend-auth - Authentication service for the ProctiraERP platform.
 *
 * Provides:
 * - Fastify auth plugin with @fastify/jwt
 * - Local credential authentication with bcrypt
 * - Token service (JWT issuance, refresh rotation, revocation)
 * - Session service (creation, validation, invalidation)
 * - Account lockout service (failure tracking, lockout, auto-unlock)
 * - RBAC plugin with route-level permission checks
 * - PostgreSQL stores for refresh tokens and sessions
 * - Keycloak auth routes (the only login path; PRC-M586)
 */

// Auth Plugin
export { authPlugin } from './auth-plugin.js';
export type { AuthPluginOptions } from './auth-plugin.js';

// JWT-only actor extraction (G-102 — never trust x-user-id / x-actor headers)
export { getActor } from './get-actor.js';
export type { Actor, ActorRequest } from './get-actor.js';

// RBAC Plugin
export { rbacPlugin } from './rbac-plugin.js';
export type { RbacPluginOptions } from './rbac-plugin.js';

// RBAC Evaluator (re-exports from @proctira/auth)
export {
  evaluatePermission,
  hasPermission,
  RbacPermissionRegistry,
  InMemoryAreaHierarchyResolver,
  DEFAULT_ROLES,
} from './rbac-evaluator.js';
export type {
  Permission,
  PermissionAction,
  RoleDefinition,
  AreaNode,
  ResourceContext,
  PermissionEvaluationResult,
  AreaHierarchyResolver,
} from './rbac-evaluator.js';

// Local Auth
export { hashPassword, verifyPassword } from './local-auth.js';

// Token Service
export { TokenService, InvalidRefreshTokenError } from './token-service.js';
export type { JwtSigner, RefreshTokenStore } from './token-service.js';

// Access-token jti/sid revocation (W1-SEC-09)
export {
  assertAccessTokenNotRevoked,
  createAccessTokenRevocationStore,
  decideAccessTokenRevocationStore,
  defaultAccessTokenRevocationTtlSeconds,
  isSharedAccessTokenRevocationStore,
  MemoryAccessTokenRevocationStore,
  RedisAccessTokenRevocationStore,
  revokeAccessTokenIdentifiers,
} from './access-token-revocation.js';
export type {
  AccessTokenClaimsForRevocation,
  AccessTokenRevocationCheckResult,
  AccessTokenRevocationFailure,
  AccessTokenRevocationKind,
  AccessTokenRevocationStore,
  AccessTokenRevocationStoreDecision,
  AccessTokenRevocationStoreEnv,
  AssertAccessTokenNotRevokedOptions,
  RedisLikeForAccessTokenRevocation,
} from './access-token-revocation.js';
// PRC-H008 / PRC-H098: tenant-wide session revocation on suspension
export {
  DEFAULT_TENANT_SESSION_REVOCATION_TTL_SECONDS,
  MemoryTenantSessionRevocationStore,
  RedisTenantSessionRevocationStore,
  createTenantSessionRevocationStore,
  isIssuedBeforeTenantRevocation,
} from './tenant-session-revocation.js';
export type {
  RedisLikeForTenantSessionRevocation,
  TenantSessionRevocationStore,
} from './tenant-session-revocation.js';
// PRC-M027: per-subject (SCIM deprovision) session revocation
export {
  DEFAULT_SUBJECT_REVOCATION_TTL_SECONDS,
  MemorySubjectSessionRevocationStore,
  RedisSubjectSessionRevocationStore,
  createSubjectSessionRevocationStore,
  isSubjectTokenRevoked,
  subjectRevocationKey,
} from './subject-session-revocation.js';
export type {
  RedisLikeForSubjectRevocation,
  SubjectRevocationEntry,
  SubjectSessionRevocationStore,
} from './subject-session-revocation.js';

// Session Service
export { SessionService } from './session-service.js';
export type { SessionStore } from './session-service.js';

// Account Lockout Service
export { AccountLockoutService } from './lockout-service.js';
export type {
  LockoutStore,
  LockoutStatus,
  FailedAttempt,
  AccountLockout,
} from './lockout-service.js';
export { InMemoryLockoutStore } from './lockout-store.js';

// PostgreSQL Stores
export { PrismaRefreshTokenStore } from './refresh-token-store.js';
export { PrismaSessionStore } from './session-store.js';

// PRC-M497: pre-MFA ticket (primary factor -> OTP send/verify binding)
export {
  createPreMfaTicketCodec,
  createPreMfaTicketCodecFromEnv,
  DEFAULT_PRE_MFA_TICKET_TTL_SECONDS,
  PRE_MFA_TICKET_HEADER,
  readPreMfaTicket,
} from './pre-mfa-ticket.js';
export type { PreMfaPrincipal, PreMfaTicketCodec } from './pre-mfa-ticket.js';

// PRC-M586: Keycloak is the only login path (owner decision 2026-11-21). The
// local-auth routes (./routes.ts) and the external-IdP routes are not mounted
// by the gateway, so they are not exported.

// External Identity Providers (OAuth2, OIDC, SAML)
export {
  // Types
  ExternalAuthError,
  // Registry
  ProviderRegistry,
  // Providers
  OAuth2Provider,
  FetchHttpClient,
  createGoogleProvider,
  extractGoogleUserInfo,
  createMicrosoftProvider,
  extractMicrosoftUserInfo,
  OIDCProvider,
  createOIDCProvider,
  SAMLProvider,
  DefaultSAMLResponseParser,
  NodeSamlResponseParser,
  createSAMLProvider,
  // Handler
  ExternalAuthHandler,
} from './external-providers/index.js';

export type {
  ExternalProviderType,
  ExternalUserProfile,
  AuthInitiationResult,
  AuthCallbackParams,
  OAuth2ProviderConfig,
  OIDCProviderConfig,
  SAMLProviderConfig,
  ExternalProviderConfig,
  ExternalAuthProvider,
  HttpClient,
  UserInfoExtractor,
  GoogleProviderOptions,
  MicrosoftProviderOptions,
  SAMLResponseParser,
  SAMLParsedResponse,
  ExternalIdentityLink,
  ExternalIdentityStore,
  ExternalAuthUserLookup,
  ExternalAuthHandlerConfig,
  ExternalAuthResult,
} from './external-providers/index.js';

// Optional Keycloak IdP (env-gated at gateway; local JWT remains default)
export { KeycloakIdentityUnavailableError, keycloakAuthPlugin } from './keycloak/plugin.js';
export type { KeycloakAuthPluginOptions } from './keycloak/plugin.js';
export {
  createMfaCompletionTicketIssuer,
  MemoryWebTicketStore,
  RedisWebTicketStore,
  registerKeycloakAuthRoutes,
  type WebTicketStore,
} from './keycloak/routes.js';
export type { KeycloakRouteConfig } from './keycloak/routes.js';
export {
  FORGOT_PASSWORD_COOLDOWN_MS,
  FORGOT_PASSWORD_DAILY_LIMIT,
  hashedEmailKey,
  isBoundToTenant,
  KeycloakPasswordReset,
  KeycloakUserActionError,
  KeycloakUserActions,
  loadKeycloakUserActionsConfig,
  USER_ACTION_LINK_LIFESPAN_SECONDS,
} from './keycloak/user-actions.js';
export type {
  KeycloakRealmUser,
  KeycloakUserActionsConfig,
  PasswordResetOutcome,
  UserActionsFetch,
} from './keycloak/user-actions.js';
export {
  PasswordLoginThrottle,
  MemoryPasswordThrottleState,
  RedisPasswordThrottleState,
  createPasswordThrottleState,
  decidePasswordThrottleStore,
} from './keycloak/password-throttle.js';
export { resolveTenantDirectory } from './tenant-directory.js';
export type { TenantDirectoryEntry, TenantDirectoryReader } from './tenant-directory.js';
export type {
  PasswordThrottleOptions,
  PasswordThrottleState,
  RedisLikeForPasswordThrottle,
} from './keycloak/password-throttle.js';
export {
  KEYCLOAK_PROVIDER,
  KeycloakIdentityError,
  InMemoryKeycloakIdentityStore,
  identityInputFromClaims,
  linkKeycloakIdentity,
} from './keycloak/identity.js';
export type {
  KeycloakIdentityInput,
  KeycloakIdentityStore,
  LinkedKeycloakUser,
} from './keycloak/identity.js';
export {
  PgKeycloakIdentityStore,
  createKeycloakIdentityStore,
} from './keycloak/pg-identity-store.js';
export type { PgKeycloakIdentityStoreOptions } from './keycloak/pg-identity-store.js';
export {
  KEYCLOAK_REALM_ROLES,
  extractKeycloakRoleNames,
  keycloakRoleCatalog,
  mapKeycloakRoles,
} from './keycloak/roles.js';
export type { KeycloakRealmRole, KeycloakRoleCatalogEntry } from './keycloak/roles.js';
export {
  KeycloakJwksClient,
  KeycloakTokenError,
  decodeJwt,
  loadKeycloakAuthConfig,
  verifyKeycloakAccessToken,
  verifyRs256,
} from './keycloak/verify.js';
export type { KeycloakAccessClaims, KeycloakAuthConfig } from './keycloak/verify.js';

// Invites (in-memory by default)
export {
  InviteUserInputSchema,
  InviteUserResponseSchema,
  validateInviteUserInput,
  createUserInviteRepository,
  InviteService,
  InMemoryUserInviteRepository,
  InviteEmailNotSentError,
  KeycloakInviteEmailSender,
  registerInviteAndTenantDirectoryRoutes,
} from './invite/index.js';
export type { InviteEmailOutcome, InviteEmailOutcomeLog } from './invite/index.js';
export type {
  InviteUserInput,
  InviteUserResponse,
  InviteValidationError,
  InviteServiceOptions,
  InviteRoutesOptions,
  InviteRepositoryConfig,
  UserInviteRepository,
  UserInviteEntity,
  InviteStatus,
  InviteEmailSender,
} from './invite/index.js';

// MFA OTP (Postgres store when DATABASE_URL is set; Twilio SMS when TWILIO_* set)
export { PgOtpChallengeStore, createOtpChallengeStore } from './pg-otp-store.js';
export {
  OtpService,
  InMemoryOtpChallengeStore,
  hashOtpCode,
  generateOtpCode,
  OtpValidationError,
  OtpAuthError,
  OtpRateLimitError,
} from './otp-service.js';
export type {
  OtpAttemptOutcome,
  OtpChallengeRecord,
  OtpChallengeStore,
  OtpServiceOptions,
  SendOtpResult,
  VerifyOtpResult,
} from './otp-service.js';
export { registerMfaRoutes } from './mfa-routes.js';
export type { MfaRoutesOptions, PrimaryAuthContext } from './mfa-routes.js';
export {
  ConsoleSmsProvider,
  TwilioSmsProvider,
  createSmsProviderFromEnv,
  redactOtpDigits,
  maskPhone,
} from './sms-provider.js';
export type { SmsMessage, SmsProvider, TwilioSmsProviderOptions } from './sms-provider.js';
