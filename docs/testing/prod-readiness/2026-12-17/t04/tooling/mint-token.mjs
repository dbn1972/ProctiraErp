#!/usr/bin/env node
// T4: HS256 access token for the headless gateway (ALLOW_LOCAL_HS_AUTH=1), same
// claim shape as packages/backend/auth/src/token-service.ts issueTokenPair.
// Usage: node mint-token.mjs <shared.json> <tenantId> <sub> [ttlSeconds]
// Writes the token to stdout only (callers keep it in a 0600 file).
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [sharedPath, tenantId, sub, ttl = '43200'] = process.argv.slice(2);
const secret = JSON.parse(readFileSync(sharedPath, 'utf8')).JWT_SECRET;
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const now = Math.floor(Date.now() / 1000);
const payload = {
  sub,
  tenantId,
  email: 't04-probe@prt1217.test',
  displayName: 'T4 DR probe',
  roles: [{ roleId: 'admin', roleName: 'Administrator', areaId: null }],
  areas: [],
  institutions: [],
  jti: randomUUID(),
  sessionId: randomUUID(),
  iat: now,
  exp: now + Number(ttl),
  iss: 'proctira-platform',
  aud: 'proctira-api',
};
const head = b64({ alg: 'HS256', typ: 'JWT' });
const body = b64(payload);
const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
process.stdout.write(`${head}.${body}.${sig}`);
