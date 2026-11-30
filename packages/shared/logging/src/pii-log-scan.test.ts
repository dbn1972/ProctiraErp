/**
 * Prod-readiness Track 3: source guard against interpolating email or phone
 * values into log message strings.
 *
 * pino redaction (DEFAULT_REDACT_PATHS) only sees structured fields. A value
 * baked into the message text, e.g. log.warn(`OTP failed for ${user.phone}`),
 * bypasses it. This scan fails when a non-test file under
 * apps/api-gateway/src or packages/backend/<pkg>/src calls
 * log/logger .info/.warn/.error with a template literal whose `${...}`
 * mentions email, phone or mobile. Plain words in the text are fine.
 * Log the id instead, or pass the value as a structured field.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/**
 * Known safe sites, as `<repo path>: <exact template literal>`. Keep it empty
 * unless the interpolated value is provably not personal data.
 */
const ALLOWLIST = new Set<string>([]);

const LOG_CALL = /\b(?:log|logger)\??\.(?:info|warn|error)\s*\(\s*(`(?:[^`\\]|\\.)*`)/g;
const PII_INTERPOLATION = /\$\{[^}]*\b\w*(?:email|phone|mobile)\w*\b[^}]*\}/i;

function findPiiTemplateLogs(source: string): string[] {
  const hits: string[] = [];
  for (const match of source.matchAll(LOG_CALL)) {
    const literal = match[1]!;
    if (PII_INTERPOLATION.test(literal)) hits.push(literal);
  }
  return hits;
}

function sourceFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir, { recursive: true }) as string[];
  } catch {
    return [];
  }
  return entries
    .filter((f) => /\.(ts|tsx|mts)$/.test(f))
    .filter((f) => !/(^|[\\/])(__tests__|node_modules|dist)([\\/]|$)/.test(f))
    .filter((f) => !/\.(test|spec)\.(ts|tsx|mts)$/.test(f))
    .map((f) => join(dir, f));
}

function scannedRoots(): string[] {
  const backend = join(repoRoot, 'packages/backend');
  const pkgs = readdirSync(backend, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => join(backend, d.name, 'src'));
  return [join(repoRoot, 'apps/api-gateway/src'), ...pkgs];
}

describe('no email/phone interpolated into log messages', () => {
  it('detects the pattern it guards against (self-check)', () => {
    expect(findPiiTemplateLogs('request.log.warn(`OTP failed for ${user.phone}`);')).toHaveLength(
      1,
    );
    expect(
      findPiiTemplateLogs('this.logger?.error(\n  `invite to ${invite.email} bounced`)'),
    ).toHaveLength(1);
    expect(findPiiTemplateLogs('log.info(`guardian ${guardianMobile} linked`)')).toHaveLength(1);
    // Words without interpolation, ids, and structured fields are fine.
    expect(findPiiTemplateLogs('log.info(`sending email digest for ${tenantId}`)')).toEqual([]);
    expect(findPiiTemplateLogs("log.info({ email }, 'invite sent')")).toEqual([]);
    expect(findPiiTemplateLogs('console.log(`${email}`)')).toEqual([]);
  });

  it('scans the gateway and every backend package', () => {
    const files = scannedRoots().flatMap(sourceFiles);
    // Guard against a path mistake making the scan vacuous.
    expect(files.length).toBeGreaterThan(100);
    expect(files.some((f) => f.endsWith('apps/api-gateway/src/app.ts'))).toBe(true);
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(repoRoot, file);
      for (const literal of findPiiTemplateLogs(readFileSync(file, 'utf8'))) {
        if (!ALLOWLIST.has(`${rel}: ${literal}`)) violations.push(`${rel}: ${literal}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
