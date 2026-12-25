/**
 * X3 (B1): signed browser IP from a server-side BFF to the gateway.
 *
 * A BFF calls the gateway server to server, so the gateway sees the BFF's address as
 * `request.ip`. For anonymous, per-IP limited routes (forgot-password) the BFF sends the
 * browser IP it observed in `x-proctira-client-ip`, signed in `x-proctira-client-ip-sig` with
 * HMAC-SHA256 over `v1.<unix seconds>.<ip>` under the shared key named by
 * CLIENT_IP_FORWARD_KEY_ENV. The gateway uses the forwarded IP only when the key is configured,
 * the signature matches and the timestamp is within CLIENT_IP_MAX_SKEW_SECONDS; otherwise it
 * keeps `request.ip`. A browser cannot mint the signature, so it cannot pick its own bucket.
 *
 * Server-only (node:crypto). Never import this from client components.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export const CLIENT_IP_HEADER = 'x-proctira-client-ip';
export const CLIENT_IP_SIGNATURE_HEADER = 'x-proctira-client-ip-sig';
/** Env var holding the shared HMAC key (same value on the BFF and the gateway). */
export const CLIENT_IP_FORWARD_KEY_ENV = 'BFF_CLIENT_IP_HMAC_KEY';
export const CLIENT_IP_MAX_SKEW_SECONDS = 300;
/** Keys shorter than this are treated as unset (fail closed to `request.ip`). */
const MIN_KEY_LENGTH = 32;

function usableKey(key: string | undefined): string | null {
  const trimmed = key?.trim();
  return trimmed && trimmed.length >= MIN_KEY_LENGTH ? trimmed : null;
}

function mac(key: string, ts: number, ip: string): string {
  return createHmac('sha256', key).update(`v1.${ts}.${ip}`).digest('hex');
}

/**
 * Headers the BFF adds to its gateway call, or `{}` when the key is unset or the IP is not a
 * literal IPv4/IPv6 address.
 */
export function signedClientIpHeaders(
  key: string | undefined,
  ip: string | null | undefined,
  nowMs: number = Date.now(),
): Record<string, string> {
  const usable = usableKey(key);
  const addr = ip?.trim() ?? '';
  if (!usable || !addr || isIP(addr) === 0) return {};
  const ts = Math.floor(nowMs / 1000);
  return {
    [CLIENT_IP_HEADER]: addr,
    [CLIENT_IP_SIGNATURE_HEADER]: `t=${ts},v1=${mac(usable, ts, addr)}`,
  };
}

type HeaderBag = Record<string, string | string[] | undefined>;

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value;
}

/**
 * The verified forwarded browser IP, or null (key unset, header missing/duplicated, bad or
 * stale signature, not an IP literal). Callers fall back to the socket/trusted-proxy IP.
 */
export function verifiedForwardedClientIp(
  key: string | undefined,
  headers: HeaderBag,
  nowMs: number = Date.now(),
): string | null {
  const usable = usableKey(key);
  if (!usable) return null;
  const ip = single(headers[CLIENT_IP_HEADER])?.trim() ?? '';
  const sig = single(headers[CLIENT_IP_SIGNATURE_HEADER]) ?? '';
  if (!ip || isIP(ip) === 0) return null;
  const match = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(sig.trim());
  if (!match) return null;
  const ts = Number(match[1]);
  if (Math.abs(Math.floor(nowMs / 1000) - ts) > CLIENT_IP_MAX_SKEW_SECONDS) return null;
  const expected = Buffer.from(mac(usable, ts, ip), 'hex');
  const given = Buffer.from(match[2]!, 'hex');
  return expected.length === given.length && timingSafeEqual(expected, given) ? ip : null;
}
