/**
 * X3 (D-UFG-07): invite emails through Keycloak. The invited address gets a Keycloak
 * "set your password" email (execute-actions-email UPDATE_PASSWORD) for a realm user bound to the
 * inviting tenant:
 *  - no realm user with the email: create one (enabled, `tenant_id` = the inviting tenant,
 *    required action UPDATE_PASSWORD, no password, no role) and email it;
 *  - exactly one enabled user already bound to the inviting tenant: email it;
 *  - a user bound to another tenant, a disabled user, several users, or any Keycloak error:
 *    throw a generic error. InviteService maps a throw to `emailSent: false`, so the admin sees
 *    no reason and no cross-tenant existence detail.
 * The invite's role is not granted in Keycloak (the admin assigns it afterwards).
 */
import {
  isBoundToTenant,
  KeycloakUserActions,
  type KeycloakUserActionsConfig,
  type UserActionsFetch,
} from '../keycloak/user-actions.js';

import type { InviteEmailSender } from './invite-repository.js';

export class InviteEmailNotSentError extends Error {
  constructor() {
    super('invite email not sent');
    this.name = 'InviteEmailNotSentError';
  }
}

export class KeycloakInviteEmailSender implements InviteEmailSender {
  private readonly actions: Pick<
    KeycloakUserActions,
    'findUsersByEmail' | 'createUser' | 'sendActionsEmail'
  >;

  constructor(
    actions:
      | Pick<KeycloakUserActions, 'findUsersByEmail' | 'createUser' | 'sendActionsEmail'>
      | KeycloakUserActionsConfig,
    fetchImpl?: UserActionsFetch,
  ) {
    this.actions =
      'findUsersByEmail' in actions ? actions : new KeycloakUserActions(actions, fetchImpl);
  }

  async sendInviteEmail(input: {
    to: string;
    displayName: string | null;
    inviteUrl: string;
    tenantId: string;
  }): Promise<void> {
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
        throw new InviteEmailNotSentError();
      }
      await this.actions.sendActionsEmail(userId, ['UPDATE_PASSWORD']);
    } catch {
      // One generic error for every refusal and failure (no Keycloak status or body detail).
      throw new InviteEmailNotSentError();
    }
  }
}
