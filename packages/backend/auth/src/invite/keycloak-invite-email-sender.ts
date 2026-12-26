/**
 * X3 (D-UFG-07): invite emails through Keycloak. The invited address gets a Keycloak
 * "set your password" email (execute-actions-email UPDATE_PASSWORD) for a realm user bound to the
 * inviting tenant:
 *  - no realm user with the email: create one (enabled, `tenant_id` = the inviting tenant,
 *    required action UPDATE_PASSWORD, no password, no role) and email it;
 *  - exactly one enabled user already bound to the inviting tenant: email it;
 *  - a user bound to another tenant, a disabled user, several users, or any Keycloak error:
 *    send nothing.
 *
 * B2 (non-enumerating): `sendInviteEmail` only accepts the request for delivery and returns
 * before any Keycloak call; the Keycloak work runs afterwards (`deliver`). So the invite answer
 * (`emailSent: true` = accepted for delivery) and its timing are the same whether or not the
 * address already has an account in another tenant. The outcome is recorded server-side as a
 * code with the tenant id only (`onOutcome`), never the address or a Keycloak body.
 * The invite's role is not granted in Keycloak (the admin assigns it afterwards).
 */
import {
  isBoundToTenant,
  KeycloakUserActions,
  type KeycloakUserActionsConfig,
  type UserActionsFetch,
} from '../keycloak/user-actions.js';

import type { InviteEmailSender } from './invite-repository.js';

/** Thrown only by a sender that refuses synchronously; the Keycloak sender never throws. */
export class InviteEmailNotSentError extends Error {
  constructor() {
    super('invite email not sent');
    this.name = 'InviteEmailNotSentError';
  }
}

/**
 * Server-side outcome of one invite delivery: `sent`; `refused` (bound to another tenant or
 * the platform, disabled, or several users); `failed` (Keycloak error).
 */
export type InviteEmailOutcome = 'sent' | 'refused' | 'failed';

export type InviteEmailOutcomeLog = (entry: {
  tenantId: string;
  outcome: InviteEmailOutcome;
  /** Keycloak HTTP status for `failed`, else null. */
  status: number | null;
}) => void;

type Actions = Pick<KeycloakUserActions, 'findUsersByEmail' | 'createUser' | 'sendActionsEmail'>;

class InviteRefused extends Error {}

export class KeycloakInviteEmailSender implements InviteEmailSender {
  private readonly actions: Actions;
  private readonly onOutcome?: InviteEmailOutcomeLog;
  private readonly schedule: (work: () => void) => void;

  constructor(
    actions: Actions | KeycloakUserActionsConfig,
    fetchImpl?: UserActionsFetch,
    options: {
      onOutcome?: InviteEmailOutcomeLog;
      /** How the deferred delivery is started (tests). Default `setImmediate`. */
      schedule?: (work: () => void) => void;
    } = {},
  ) {
    this.actions =
      'findUsersByEmail' in actions ? actions : new KeycloakUserActions(actions, fetchImpl);
    this.onOutcome = options.onOutcome;
    this.schedule = options.schedule ?? ((work) => void setImmediate(work));
  }

  /** Accepts the invite for delivery and returns at once; `deliver` runs afterwards. */
  async sendInviteEmail(input: {
    to: string;
    displayName: string | null;
    inviteUrl: string;
    tenantId: string;
  }): Promise<void> {
    this.schedule(() => {
      void this.deliver(input).then((result) => {
        try {
          this.onOutcome?.({ tenantId: input.tenantId, ...result });
        } catch {
          // A logging failure never surfaces.
        }
      });
    });
  }

  /** The Keycloak work. Never throws; resolves to the outcome code (and status on failure). */
  async deliver(input: {
    to: string;
    displayName: string | null;
    tenantId: string;
  }): Promise<{ outcome: InviteEmailOutcome; status: number | null }> {
    try {
      const email = input.to.trim().toLowerCase();
      const users = await this.actions.findUsersByEmail(email);
      let userId: string;
      if (users.length === 0) {
        userId = await this.actions.createUser({
          email,
          firstName: input.displayName?.trim() || undefined,
          tenantId: input.tenantId,
        });
      } else if (
        users.length === 1 &&
        users[0]!.enabled === true &&
        isBoundToTenant(users[0]!, input.tenantId)
      ) {
        userId = users[0]!.id;
      } else {
        throw new InviteRefused();
      }
      await this.actions.sendActionsEmail(userId, ['UPDATE_PASSWORD']);
      return { outcome: 'sent', status: null };
    } catch (error) {
      if (error instanceof InviteRefused) return { outcome: 'refused', status: null };
      const status = (error as { status?: unknown } | null)?.status;
      return { outcome: 'failed', status: typeof status === 'number' ? status : null };
    }
  }
}
