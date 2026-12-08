/**
 * @proctira/backend-communication — campaigns and emergency blasts.
 */

export { communicationPlugin } from './communication-plugin.js';
export type { CommunicationPluginOptions } from './communication-plugin.js';

export { CommunicationService } from './communication-service.js';

export type {
  CampaignEntity,
  EmergencyBlastEntity,
  CommunicationRepository,
} from './communication-repository.js';

export { InMemoryCommunicationRepository } from './in-memory-repository.js';

export {
  createCommunicationRepository,
  isPgCommunicationEnabled,
} from './create-communication-repository.js';
export {
  PgCommunicationRepository,
  createPgCommunicationRepository,
  getSharedCommunicationPool,
  ensureCommunicationSchema,
} from './pg-communication-repository.js';

export {
  CreateCampaignSchema,
  CreateEmergencyBlastSchema,
  ConfirmEmergencySchema,
  CampaignParamsSchema,
  EmergencyParamsSchema,
  AudiencePreviewSchema,
} from './schemas.js';
export type {
  CreateCampaignInput,
  CreateEmergencyBlastInput,
  ConfirmEmergencyInput,
  AudiencePreviewInput,
} from './schemas.js';

export { estimateAudience } from './audience.js';
export type { AudiencePreviewResult } from './audience.js';
export {
  AUDIENCE_NOT_EXPANDABLE,
  AUDIENCE_TOO_LARGE,
  NON_STAFF_BUILT_IN_ROLE_IDS,
  expandStaffRoleAudience,
} from './audience-expansion.js';
export type { StaffRecipientPort, StaffRoleRef, StaffUserRef } from './audience-expansion.js';
export { fetchLiveAudienceCounts } from './live-audience.js';
export type { LiveAudienceCounts } from './live-audience.js';

export {
  createSandboxDeliveryAdapter,
  createUnimplementedLiveDeliveryAdapter,
  createDeliveryAdapterFromEnv,
  COMMS_SANDBOX_HONESTY_NOTE,
  COMMS_LIVE_UNIMPLEMENTED_NOTE,
} from './delivery-adapter.js';
export type {
  CommunicationDeliveryAdapter,
  DeliveryRequest,
  DeliveryResult,
  DeliveryChannel,
} from './delivery-adapter.js';
export type { CommunicationAuditEvent, CommunicationAuditSink } from './communication-service.js';

export { registerCommunicationRoutes } from './routes.js';
export type { CommunicationRoutesOptions } from './routes.js';

export { CircularsService } from './circulars-service.js';
export type { CircularAuditEvent, CircularAuditSink } from './circulars-service.js';
export { registerCircularRoutes, type CircularRecipientBinding } from './circulars-routes.js';
export { InMemoryCircularStore } from './circular-store.js';
export { PgCircularStore, ensureCircularSchema } from './pg-circular-store.js';
export { createCircularStore } from './create-circular-store.js';
export {
  createSandboxWhatsAppAdapter,
  createUnimplementedLiveWhatsAppAdapter,
  createWhatsAppAdapter,
  WHATSAPP_SANDBOX_HONESTY_NOTE,
  WHATSAPP_LIVE_UNIMPLEMENTED_NOTE,
  WHATSAPP_LIVE_MISSING_CREDS_NOTE,
  WHATSAPP_REQUIRED_LIVE_ENV_VARS,
  WHATSAPP_LIVE_ENV_VARS,
} from './whatsapp-adapter.js';
export type {
  WhatsAppChannelAdapter,
  WhatsAppSendRequest,
  WhatsAppSendResult,
} from './whatsapp-adapter.js';
export {
  CreateCircularSchema,
  AckCircularSchema,
  AckCircularOnBehalfSchema,
  ACK_ON_BEHALF_REASON_MAX,
} from './circular-schemas.js';

export {
  normalizeCommunicationRoles,
  hasCommunicationAccess,
  assertCommunicationAccess,
  isCommunicationPortalPath,
  communicationActionForPath,
} from './communication-access.js';
export type { CommunicationAction } from './communication-access.js';
export {
  communicationRequestRoles,
  communicationHasUser,
  requireCommunicationAction,
  enforceCommunicationRouteAccess,
} from './communication-http-guard.js';
