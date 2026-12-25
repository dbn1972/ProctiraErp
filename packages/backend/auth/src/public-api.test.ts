/**
 * PRC-M586: Keycloak is the only login path (owner decision 2026-11-21). The
 * local-auth routes (`registerAuthRoutes`) and the external-IdP routes
 * (`registerExternalAuthRoutes`) are not mounted by the gateway, so the package
 * does not export them: no consumer can mount a second login path by accident.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import * as backendAuth from './index.js';

const PACKAGE_JSON = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');

describe('PRC-M586 @proctira/backend-auth public API', () => {
  it('does not export the unmounted local-auth or external-IdP route registrars', () => {
    const exported = Object.keys(backendAuth);
    expect(exported).not.toContain('registerAuthRoutes');
    expect(exported).not.toContain('registerExternalAuthRoutes');
  });

  it('keeps the Keycloak route registrar as the login path', () => {
    expect(typeof backendAuth.registerKeycloakAuthRoutes).toBe('function');
  });

  it('has no ./routes subpath export', () => {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')) as {
      exports: Record<string, string>;
    };
    expect(Object.keys(pkg.exports)).not.toContain('./routes');
  });
});
