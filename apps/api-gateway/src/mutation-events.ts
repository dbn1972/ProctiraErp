/**
 * PRC-M600: in-process events for committed gateway mutations.
 *
 * Domain plugins are registered in encapsulated scopes, so a subscriber (the notification
 * rule consumer) cannot hook other domains' routes itself. The root app emits one event per
 * successful authenticated POST/PUT/PATCH/DELETE under /api/v1 after the response is sent,
 * and subscribers run off the request path (a subscriber error never affects the response).
 *
 * The payload carries identifiers only (entity type, entity id, method, path), never request
 * or response bodies, which may hold PII/PHI.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';

import { entityTypeForPath, resolveAuditEntityId, shouldAuditMutation } from './mutation-audit.js';

export interface MutationEvent {
  tenantId: string;
  entityType: string;
  event: 'create' | 'update' | 'delete';
  payload: { entityId: string; entityType: string; method: string; path: string };
}

export type MutationEventSubscriber = (event: MutationEvent) => Promise<unknown>;

export class MutationEventBus {
  private readonly subscribers: MutationEventSubscriber[] = [];

  subscribe(subscriber: MutationEventSubscriber): void {
    this.subscribers.push(subscriber);
  }

  get size(): number {
    return this.subscribers.length;
  }

  /** Runs every subscriber; resolves once all settle. Errors go to `onError`. */
  async emit(event: MutationEvent, onError: (err: unknown) => void): Promise<void> {
    await Promise.all(
      this.subscribers.map(async (subscriber) => {
        try {
          await subscriber(event);
        } catch (err) {
          onError(err);
        }
      }),
    );
  }
}

const EVENT_FOR_METHOD: Record<string, MutationEvent['event']> = {
  POST: 'create',
  PUT: 'update',
  PATCH: 'update',
  DELETE: 'delete',
};

/** The event for a finished request, or null when it is not a committed mutation. */
export function mutationEventFor(
  method: string,
  url: string,
  statusCode: number,
  user: { tenantId?: string } | undefined,
  responsePayload?: unknown,
): MutationEvent | null {
  const event = EVENT_FOR_METHOD[method.toUpperCase()];
  if (!event || statusCode < 200 || statusCode >= 300) return null;
  if (!shouldAuditMutation(method, url)) return null;
  const tenantId = user?.tenantId;
  if (!tenantId) return null;
  const path = url.split('?')[0] ?? url;
  const entityType = entityTypeForPath(path);
  return {
    tenantId,
    entityType,
    event,
    payload: {
      // The created/changed id from the response body (`id` / `data.id`), else the path.
      entityId: resolveAuditEntityId(path, responsePayload),
      entityType,
      method: method.toUpperCase(),
      path,
    },
  };
}

const RESPONSE_PAYLOAD = Symbol('proctira.mutationEventPayload');
type WithPayload = FastifyRequest & { [RESPONSE_PAYLOAD]?: unknown };

export function registerMutationEventHook(app: FastifyInstance, bus: MutationEventBus): void {
  // Keep a reference to the serialised body only to read its `id` after the response.
  app.addHook('onSend', async (request, _reply, payload) => {
    if (bus.size > 0 && typeof payload === 'string') {
      (request as WithPayload)[RESPONSE_PAYLOAD] = payload;
    }
    return payload;
  });
  app.addHook('onResponse', async (request: FastifyRequest, reply) => {
    if (bus.size === 0) return;
    // An idempotency replay (plugins/idempotency.ts) returns the cached response without
    // running the handler, so nothing was committed and no event is emitted.
    if (reply.getHeader('x-idempotency-replay') !== undefined) return;
    const user = (request as FastifyRequest & { user?: { tenantId?: string } }).user;
    const event = mutationEventFor(
      request.method,
      request.url,
      reply.statusCode,
      user,
      (request as WithPayload)[RESPONSE_PAYLOAD],
    );
    if (!event) return;
    void bus.emit(event, (err) =>
      request.log.error(
        { err: err instanceof Error ? err.message : String(err), entityType: event.entityType },
        'mutation event subscriber failed (PRC-M600)',
      ),
    );
  });
}
