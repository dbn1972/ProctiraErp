/**
 * Record id pattern for web forms, server actions and route handlers (AIT-T05-004).
 *
 * Any RFC 4122 / RFC 9562 UUID: versions 1-8, RFC variant. It mirrors the
 * gateway's `UuidSchema` (`packages/shared/validation/src/schemas/uuid.ts`,
 * PRC-L357 / UATENV-D35). Record ids are uuid columns; the seeds use
 * `uuid_generate_v5` and migrated data other versions, so a v4-only pattern
 * refused almost every seeded student before the request reached the API.
 *
 * Keys this app mints itself (idempotency keys, sync operation ids) are v4 and
 * keep their own v4 checks.
 */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}
