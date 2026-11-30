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
