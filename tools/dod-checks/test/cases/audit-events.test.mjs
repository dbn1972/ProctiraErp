/**
 * Fixture tests for the audit-event emission check (PRC-L504). Runs the real
 * `runAuditEventsCheck` against a synthetic backend tree.
 */
import { runAuditEventsCheck } from '../../src/checks/audit-events.mjs';
import { withBackendFixture } from './fixture-utils.mjs';

export const title = 'audit-events: write routes must emit audit events';

const WRITE_ROUTE = `export async function feeRoutes(app: any) {
  app.post('/fees', async (req: any) => app.feeService.create(req.body));
}
`;

const SILENT_SERVICE = `export class FeeService {
  async create(input: any) { return input; }
}
`;

async function warningsFor(files) {
  return withBackendFixture(files, async (backendDir) => {
    const report = await runAuditEventsCheck({ backendDir });
    return report.findings.filter((f) => f.severity === 'warning');
  });
}

export async function run() {
  const results = [];

  const flagged = await warningsFor({
    'fees/src/fee-routes.ts': WRITE_ROUTE,
    'fees/src/fee-service.ts': SILENT_SERVICE,
  });
  results.push({
    name: 'write route with no audit emission in routes or services is flagged',
    ok: flagged.length === 1 && /"fees"/.test(flagged[0].message) && flagged[0].line === 2,
    message: JSON.stringify(flagged),
  });

  const viaService = await warningsFor({
    'fees/src/fee-routes.ts': WRITE_ROUTE,
    'fees/src/fee-service.ts': `export class FeeService {
  constructor(private readonly auditService: any) {}
  async create(input: any) {
    await this.auditService.record({ action: 'fee.create' });
    return input;
  }
}
`,
  });
  results.push({
    name: 'audit integration in the service file satisfies the check',
    ok: viaService.length === 0,
    message: JSON.stringify(viaService),
  });

  const exempt = await warningsFor({
    'fees/src/fee-routes.ts': `export async function feeRoutes(app: any) {
  app.get('/fees', async () => []);
}
`,
    'audit/src/audit-routes.ts': WRITE_ROUTE,
  });
  results.push({
    name: 'read-only routes and the audit service itself are exempt',
    ok: exempt.length === 0,
    message: JSON.stringify(exempt),
  });

  // PRC-M410: the word "audit" without an audit call is not integration.
  const notEvidence = {
    'a comment mentioning audit': `export class FeeService {
  // TODO: audit this later
  async create(input: any) { return input; }
}
`,
    'a bare audit import': `import { AuditService } from '@proctira/audit';
export class FeeService {
  async create(input: any) { return input; }
}
`,
    'a string containing audit': `export class FeeService {
  async create(input: any) { const auditNote = 'audit'; return { ...input, note: auditNote }; }
}
`,
  };
  for (const [label, service] of Object.entries(notEvidence)) {
    const warned = await warningsFor({
      'fees/src/fee-routes.ts': WRITE_ROUTE,
      'fees/src/fee-service.ts': service,
    });
    results.push({
      name: `PRC-M410: ${label} is not audit evidence (still warns)`,
      ok: warned.length === 1,
      message: JSON.stringify(warned),
    });
  }

  const routeCall = await warningsFor({
    'fees/src/fee-routes.ts': `export async function feeRoutes(app: any) {
  app.post('/fees', async (req: any) => {
    const fee = await app.feeService.create(req.body);
    await recordAudit(req, { action: 'fee.create', id: fee.id });
    return fee;
  });
}
`,
    'fees/src/fee-service.ts': SILENT_SERVICE,
  });
  results.push({
    name: 'PRC-M410: an audit call in the route file satisfies the check',
    ok: routeCall.length === 0,
    message: JSON.stringify(routeCall),
  });

  // PRC-M410: a declaration (type signature or method body) is not a call.
  const declarations = {
    'an interface method signature': `interface Deps { recordAudit(e: unknown): Promise<void>; }
export class FeeService {
  constructor(private readonly deps: Deps) {}
  async create(input: any) { return input; }
}
`,
    'a declared-but-uncalled audit method': `export class FeeService {
  async audit(e: unknown) { return e; }
  async create(input: any) { return input; }
}
`,
  };
  for (const [label, service] of Object.entries(declarations)) {
    const warned = await warningsFor({
      'fees/src/fee-routes.ts': WRITE_ROUTE,
      'fees/src/fee-service.ts': service,
    });
    results.push({
      name: `PRC-M410: ${label} is not audit evidence (still warns)`,
      ok: warned.length === 1,
      message: JSON.stringify(warned),
    });
  }

  // PRC-M410: a regex literal containing a quote/backtick must not hide code.
  const regexLiteral = await warningsFor({
    'fees/src/fee-routes.ts': WRITE_ROUTE,
    'fees/src/fee-service.ts': `export class FeeService {
  constructor(private readonly auditService: any) {}
  async create(i: any) {
    const re = /\`/;
    await this.auditService.record(i);
    return re.test(i);
  }
}
`,
  });
  results.push({
    name: 'PRC-M410: an audit call after a regex literal with a backtick is still seen',
    ok: regexLiteral.length === 0,
    message: JSON.stringify(regexLiteral),
  });

  const division = await warningsFor({
    'fees/src/fee-routes.ts': WRITE_ROUTE,
    'fees/src/fee-service.ts': `export class FeeService {
  async create(total: number, x: any) {
    const half = total / 2; await recordAudit(x);
    return half;
  }
}
`,
  });
  results.push({
    name: 'PRC-M410: division is not read as a regex literal',
    ok: division.length === 0,
    message: JSON.stringify(division),
  });

  // PRC-M410: per-handler call graph. Audit evidence elsewhere in the
  // package no longer covers a handler whose own path never audits.
  const AUDITED_SERVICE = `export class FeeService {
  constructor(private readonly auditService: any) {}
  async create(input: any) {
    await this.persist(input);
    return input;
  }
  private async persist(input: any) {
    await this.auditService.record({ action: 'fee.create', input });
  }
  async remove(id: string) { return id; }
}
`;
  const mixed = await warningsFor({
    'fees/src/fee-routes.ts': `export async function feeRoutes(app: any) {
  app.post('/fees', async (req: any) => app.feeService.create(req.body));
  app.delete('/fees/:id', async (req: any) => app.feeService.remove(req.params.id));
}
`,
    'fees/src/fee-service.ts': AUDITED_SERVICE,
  });
  results.push({
    name: 'PRC-M410: only the handler whose call graph reaches no audit call is flagged (transitive service call counts)',
    ok: mixed.length === 1 && mixed[0].line === 3 && /DELETE \/fees\/:id/.test(mixed[0].message),
    message: JSON.stringify(mixed),
  });

  const unrelated = await warningsFor({
    'fees/src/fee-routes.ts': WRITE_ROUTE,
    'fees/src/fee-service.ts': `export class FeeService {
  constructor(private readonly auditService: any) {}
  async create(input: any) { return input; }
  async exportReport() { await this.auditService.record({ action: 'fee.export' }); }
}
`,
  });
  results.push({
    name: 'PRC-M410: an audit call in an unrelated method does not cover the handler',
    ok: unrelated.length === 1 && /POST \/fees/.test(unrelated[0].message),
    message: JSON.stringify(unrelated),
  });

  const named = await warningsFor({
    'fees/src/fee-routes.ts': `async function createFee(req: any) {
  await recordAudit(req, { action: 'fee.create' });
  return req.body;
}
export async function feeRoutes(app: any) {
  app.post('/fees', { schema: {} }, createFee);
  app.route({ method: 'PATCH', url: '/fees/:id', handler: async (req: any) => req.body });
}
`,
    'fees/src/fee-service.ts': SILENT_SERVICE,
  });
  results.push({
    name: 'PRC-M410: a named handler is resolved; an unaudited .route({ method }) handler is flagged',
    ok: named.length === 1 && /PATCH \/fees\/:id/.test(named[0].message) && named[0].line === 7,
    message: JSON.stringify(named),
  });

  const hook = await warningsFor({
    'fees/src/fee-routes.ts': `export async function feeRoutes(app: any) {
  app.addHook('onResponse', async (req: any) => { await app.auditService.record(req); });
  app.post('/fees', async (req: any) => app.feeService.create(req.body));
}
`,
    'fees/src/fee-service.ts': SILENT_SERVICE,
  });
  results.push({
    name: 'PRC-M410: an audit hook registered in the route file covers its write routes',
    ok: hook.length === 0,
    message: JSON.stringify(hook),
  });

  return results;
}
