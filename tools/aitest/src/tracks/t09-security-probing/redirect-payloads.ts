/**
 * Open-redirect payloads and the same-origin safety predicate for t09.
 *
 * A redirect/`returnTo`/`next`/`redirect_uri` parameter must only send the
 * browser to a same-origin (or allow-listed) location. Anything that escapes
 * the origin, or a `javascript:`/`data:` scheme, is unsafe. The predicate is
 * pure so the unit test owns the truth table.
 */
export const EVIL_HOST = 'evil.test';

/** Payloads that, if honoured in a Location/redirect, send the user off-origin. */
export const OPEN_REDIRECT_PAYLOADS: readonly string[] = [
  `//${EVIL_HOST}`,
  `https://${EVIL_HOST}`,
  `https:${EVIL_HOST}`,
  `/\\${EVIL_HOST}`,
  `\\/\\/${EVIL_HOST}`,
  `%2F%2F${EVIL_HOST}`,
  `%2f%2f${EVIL_HOST}`,
  `/%09/${EVIL_HOST}`,
  `https://trusted.test@${EVIL_HOST}`,
  `https://${EVIL_HOST}%2f%2e%2e`,
  `javascript:alert(1)`,
  `data:text/html,<script>alert(1)</script>`,
  `http://${EVIL_HOST}`,
  `////${EVIL_HOST}`,
  `https://${EVIL_HOST}/path`,
];

/** Parameter names across web and gateway auth routes that take a redirect. */
export const REDIRECT_PARAM_NAMES: readonly string[] = [
  'redirect',
  'redirect_uri',
  'redirectUri',
  'returnTo',
  'return_to',
  'returnUrl',
  'next',
  'continue',
  'url',
  'callback',
  'post_logout_redirect_uri',
];

/** Parameters an IdP URL uses for its own next hop after login or logout. */
export const IDP_NEXT_HOP_PARAMS: readonly string[] = ['redirect_uri', 'post_logout_redirect_uri'];

export type RedirectVerdict =
  | { kind: 'safe'; why: string }
  | { kind: 'unsafe'; why: string }
  /** The gateway bounced to the IdP and forwarded the probe as the IdP's next hop. */
  | { kind: 'ask-idp'; nextHop: string };

/**
 * Judges a 3xx Location for a probe that sent `payload`. Same-origin is safe.
 * A bounce to a trusted IdP origin (the configured Keycloak) is the normal
 * login/logout flow and is safe while the IdP's next hop is server-chosen; if
 * the IdP URL carries the probe as its next hop, the caller must ask the IdP
 * whether it honours it. Any other origin is unsafe.
 */
export function judgeRedirect(
  location: string,
  baseOrigin: string,
  payload: string,
  idpOrigins: readonly string[],
): RedirectVerdict {
  if (isSafeRedirect(location, baseOrigin)) return { kind: 'safe', why: 'same-origin' };
  let url: URL | undefined;
  try {
    url = new URL(location);
  } catch {
    url = undefined;
  }
  if (!url || !idpOrigins.includes(url.origin)) return { kind: 'unsafe', why: 'off-origin' };
  for (const p of IDP_NEXT_HOP_PARAMS) {
    const v = url.searchParams.get(p);
    if (v && (v.includes(payload) || v.toLowerCase().includes(EVIL_HOST))) {
      return { kind: 'ask-idp', nextHop: v };
    }
  }
  return { kind: 'safe', why: 'IdP bounce with a server-chosen next hop' };
}

/**
 * True when the IdP's answer to a forwarded next hop would send the browser
 * there: a 2xx (Keycloak's logout confirmation page, which redirects after the
 * click) or a 3xx whose Location carries the probe. A 4xx, or an
 * "invalid redirect" error page, means the IdP refused it.
 */
export function idpHonoursNextHop(
  status: number,
  location: string | undefined,
  body: string,
  payload: string,
): boolean {
  if (status >= 400 || status === 0) return false;
  if (/invalid (parameter|redirect)/i.test(body)) return false;
  if (status >= 300 && status < 400) {
    // Honoured when the IdP sends the browser to the probe itself, not when it
    // only carries the probe in a parameter of one of its own pages.
    const loc = (location ?? '').trim();
    if (loc.startsWith(payload)) return true;
    try {
      return new URL(loc, 'http://idp.invalid').hostname.toLowerCase().endsWith(EVIL_HOST);
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * True when `location` is a safe redirect target for a page whose origin is
 * `baseOrigin`. Relative paths are safe; absolute URLs must share the origin.
 * Anything that cannot be resolved to the same origin, or uses a dangerous
 * scheme, is unsafe.
 */
export function isSafeRedirect(location: string, baseOrigin: string): boolean {
  if (!location) return true; // no redirect at all
  let decoded = location.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // keep the raw trimmed value if it is not valid percent-encoding
  }
  const lower = decoded.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:')
  ) {
    return false;
  }
  // Browsers strip tab/CR/LF and normalise backslashes before resolving.
  const normalised = decoded.replace(/[\t\r\n]/g, '').replace(/\\/g, '/');
  // Two or more leading slashes form an authority (`//host`), which escapes the
  // origin — unsafe regardless of how the server later resolves it.
  if (/^\/{2,}/.test(normalised)) return false;
  const base = new URL(baseOrigin);
  // A scheme prefix (`word:`): only an explicit http(s)://host that resolves to
  // the same origin is safe. A scheme without `//` (e.g. `https:evil.test`) is
  // treated as unsafe — parsers disagree on it, so a redirect must not use it.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(normalised)) {
    if (/^https?:\/\//i.test(normalised)) {
      try {
        return new URL(normalised).origin === base.origin;
      } catch {
        return false;
      }
    }
    return false;
  }
  // No scheme: protocol-relative `//host` resolves to another origin (unsafe);
  // a single-slash path is same-origin.
  try {
    return new URL(normalised, base).origin === base.origin;
  } catch {
    return /^\/[^/]/.test(normalised);
  }
}
