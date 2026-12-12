/**
 * AIT-T09-005: refuse U+0000 in request text before it reaches Postgres.
 *
 * Postgres text columns cannot hold a NUL character, so a NUL byte in a query
 * parameter or JSON string field used to fail the statement ("invalid byte
 * sequence for encoding UTF8: 0x00") and surface as 500. The gateway now
 * answers 400 VALIDATION_ERROR up front, for every route.
 *
 * Checked: query string, path params and parsed JSON bodies (object or array),
 * keys and string values. Raw bodies (Buffer, text, multipart streams) are left
 * to their routes.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const NUL = '\u0000';

/** Returns the dotted path of the first key or string value holding U+0000, else null. */
export function findNulCharacter(value: unknown, root: string): string | null {
  // Iterative walk: a deeply nested JSON body must not overflow the stack.
  const stack: Array<{ value: unknown; path: string }> = [{ value, path: root }];
  while (stack.length > 0) {
    const { value: current, path } = stack.pop()!;
    if (typeof current === 'string') {
      if (current.includes(NUL)) return path;
      continue;
    }
    if (current === null || typeof current !== 'object' || Buffer.isBuffer(current)) continue;
    for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
      const childPath = `${path}.${key.replaceAll(NUL, '\\u0000')}`;
      if (key.includes(NUL)) return childPath;
      stack.push({ value: child, path: childPath });
    }
  }
  return null;
}

export function registerNulByteGuard(app: FastifyInstance): void {
  app.addHook('preValidation', async (request: FastifyRequest, reply: FastifyReply) => {
    const field =
      findNulCharacter(request.query, 'query') ??
      findNulCharacter(request.params, 'params') ??
      (request.body !== null && typeof request.body === 'object'
        ? findNulCharacter(request.body, 'body')
        : null);
    if (!field) return;
    return reply.status(400).send({
      code: 'VALIDATION_ERROR',
      message: 'Request text must not contain a NUL (U+0000) character',
      statusCode: 400,
      errors: [{ field, message: 'NUL (U+0000) character is not allowed', rule: 'no_nul' }],
    });
  });
}
