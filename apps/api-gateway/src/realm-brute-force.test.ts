/**
 * AIT-T09-003: the base realm (docker-compose import, copied for production) has Keycloak
 * brute-force detection on, matching the UAT render (tools/scripts/uatenv/uatenv-render.mjs).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../..');

describe('infra/keycloak/proctira-realm.json login lockout', () => {
  it('turns on temporary brute-force lockout after at most 10 failures', () => {
    const realm = JSON.parse(
      readFileSync(join(REPO_ROOT, 'infra/keycloak/proctira-realm.json'), 'utf8'),
    ) as { bruteForceProtected?: boolean; permanentLockout?: boolean; failureFactor?: number };
    expect(realm.bruteForceProtected).toBe(true);
    expect(realm.permanentLockout).toBe(false);
    expect(realm.failureFactor).toBeGreaterThan(0);
    expect(realm.failureFactor).toBeLessThanOrEqual(10);
  });
});
