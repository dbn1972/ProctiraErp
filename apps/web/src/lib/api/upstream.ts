/**
 * Bounds for direct upstream calls made by `app/api/**` route handlers (PRC-M134).
 *
 * `proxyToGateway` / `fetchFromGateway` already apply a timeout and a size cap. Route
 * handlers that call `fetch` themselves (auth, PDF downloads, branding, directory
 * context) did not: a hung gateway held the Next.js request open indefinitely, and a
 * non-ok upstream body was read in full with `.text()` before being passed on.
 *
 * No imports on purpose: auth route tests mock `@/lib/api/gateway`, and this module must
 * not pull it in.
 */

/** Upstream timeout for a direct route-handler call (ms). Same as `PROXY_TIMEOUT_MS`. */
export const UPSTREAM_TIMEOUT_MS = 30_000;

/** Largest upstream error body a route handler reads and passes on (bytes). */
export const UPSTREAM_ERROR_BODY_MAX_BYTES = 64 * 1024;

/** A fresh timeout signal for one upstream `fetch`. */
export function upstreamSignal(timeoutMs: number = UPSTREAM_TIMEOUT_MS): AbortSignal {
  return AbortSignal.timeout(timeoutMs);
}

/** True when `fetch` rejected because {@link upstreamSignal} fired. */
export function isUpstreamTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

/** Fixed JSON error for a failed upstream call: 504 on timeout, 502 otherwise. */
export function upstreamFailureResponse(error: unknown): Response {
  const timeout = isUpstreamTimeout(error);
  return Response.json(
    {
      code: timeout ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
      message: timeout
        ? 'The upstream service did not respond in time.'
        : 'The upstream service is unavailable.',
    },
    { status: timeout ? 504 : 502 },
  );
}

/**
 * Read at most `maxBytes` of an upstream body as UTF-8 text and cancel the rest, so an
 * oversized error body is never buffered whole.
 */
export async function readTextCapped(
  response: Response,
  maxBytes: number = UPSTREAM_ERROR_BODY_MAX_BYTES,
): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      const take =
        value.byteLength > maxBytes - total ? value.subarray(0, maxBytes - total) : value;
      chunks.push(take);
      total += take.byteLength;
    }
  } catch {
    // A body that errors mid-read is passed on as what was read so far.
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}
