/**
 * PRC-M013 (owner decision 2026-11-21, topic 5 extended to scholarship): the scholarship routes
 * hand the verified caller to the service, which hands the repository a same-transaction audit
 * factory with real before/after values (no body hash, no placeholder before-state).
 *
 * Failing-first: on origin/main 5d891bf2 no repository mutation receives an audit factory.
 * The transaction proof (rollback on a failed append) is scholarship-txn-audit.live.test.ts.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';
import { InMemoryScholarshipRepository } from './in-memory-repository.js';
import type { ScholarshipAuditFactory } from './scholarship-audit.js';
import { scholarshipPlugin } from './scholarship-plugin.js';
import type { ScholarshipProgramEntity } from './scholarship-repository.js';

const TENANT_ID = 'tenant-001';
const USER = { sub: 'bursar-7', displayName: 'Bursar Seven', roles: ['bursar'] };

type Recorded = { method: string; row: unknown; before: unknown; entry: unknown };

class RecordingRepository extends InMemoryScholarshipRepository {
  readonly recorded: Recorded[] = [];

  override async createProgram(
    data: Omit<ScholarshipProgramEntity, 'createdAt' | 'updatedAt'>,
    audit?: ScholarshipAuditFactory<ScholarshipProgramEntity>,
  ) {
    const row = await super.createProgram(data);
    if (audit)
      this.recorded.push({ method: 'createProgram', row, before: null, entry: audit(row, null) });
    return row;
  }

  override async updateProgram(
    id: string,
    tenantId: string,
    data: Partial<ScholarshipProgramEntity>,
    audit?: ScholarshipAuditFactory<ScholarshipProgramEntity>,
  ) {
    const before = await this.findProgramById(id, tenantId);
    const row = await super.updateProgram(id, tenantId, data);
    if (audit && row) {
      this.recorded.push({ method: 'updateProgram', row, before, entry: audit(row, before) });
    }
    return row;
  }

  override async deleteProgram(
    id: string,
    tenantId: string,
    audit?: ScholarshipAuditFactory<{ id: string }>,
  ) {
    const ok = await super.deleteProgram(id, tenantId);
    if (audit && ok) {
      this.recorded.push({
        method: 'deleteProgram',
        row: { id },
        before: null,
        entry: audit({ id }, null),
      });
    }
    return ok;
  }
}

async function buildApp(repository: RecordingRepository): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('tenantId', '');
  app.addHook('onRequest', async (request) => {
    (request as unknown as { tenantId: string }).tenantId = TENANT_ID;
    (request as unknown as { user: typeof USER }).user = USER;
  });
  await app.register(scholarshipPlugin, { repository });
  await app.ready();
  return app;
}

describe('PRC-M013 scholarship routes pass a same-transaction audit factory', () => {
  it('create, update and delete a programme each hand the repository the verified actor', async () => {
    const repository = new RecordingRepository();
    const app = await buildApp(repository);

    const created = await app.inject({
      method: 'POST',
      url: '/scholarships/programs',
      payload: {
        name: 'Merit 2026',
        applicationStartDate: '2026-01-01',
        applicationEndDate: '2026-06-30',
        totalSlots: 10,
        amountPerRecipient: 5000,
        eligibility: {},
      },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { id: string }).id;

    const updated = await app.inject({
      method: 'PUT',
      url: `/scholarships/programs/${id}`,
      payload: { totalSlots: 12 },
    });
    expect(updated.statusCode).toBe(200);

    const deleted = await app.inject({ method: 'DELETE', url: `/scholarships/programs/${id}` });
    expect(deleted.statusCode).toBeLessThan(300);

    expect(repository.recorded.map((r) => r.method)).toEqual([
      'createProgram',
      'updateProgram',
      'deleteProgram',
    ]);
    const [create, update, remove] = repository.recorded.map(
      (r) => r.entry as Record<string, unknown>,
    );
    for (const entry of [create, update, remove]) {
      expect(entry).toMatchObject({
        entityType: 'scholarship_program',
        entityId: id,
        userId: USER.sub,
        userName: USER.displayName,
      });
    }
    expect(create).toMatchObject({
      operation: 'CREATE',
      beforeValues: null,
      afterValues: { name: 'Merit 2026', totalSlots: 10, status: 'draft' },
      metadata: { regulated: 'scholarship.program.create', atomic: true },
    });
    expect(update).toMatchObject({
      operation: 'UPDATE',
      beforeValues: { totalSlots: 10 },
      afterValues: { totalSlots: 12 },
      metadata: { regulated: 'scholarship.program.update' },
    });
    expect(remove).toMatchObject({
      operation: 'DELETE',
      beforeValues: { name: 'Merit 2026', totalSlots: 12 },
      afterValues: null,
      metadata: { regulated: 'scholarship.program.delete' },
    });
    await app.close();
  });
});
