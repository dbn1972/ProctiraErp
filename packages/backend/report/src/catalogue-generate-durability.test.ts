/**
 * PRC-L144: report generation is atomic, idempotent and self-healing.
 *
 * Failing-first: on base the blob and the artifact row were written before the
 * run was completed in separate steps, so a failed completion left an artifact
 * row and a blob behind; a retry with the same Idempotency-Key generated a second
 * run; and a run left 'running' by a crash stayed 'running' forever. With the
 * fix the artifact row and the completed run commit together (the blob is
 * removed when that fails), a same-key retry returns the first run, and the
 * scheduler sweep fails runs stuck in 'running'.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { InMemoryReportBlobStore } from './blob-store.js';
import { reportCataloguePlugin } from './catalogue-plugin.js';
import {
  CatalogueService,
  REPORT_RUN_STALE_ERROR,
  REPORT_RUN_STALE_MS,
} from './catalogue-service.js';
import { InMemoryReportStore, type ReportRunRecord } from './report-store.js';

const TENANT = '00000000-0000-4000-8000-00000000a144';
const ACTOR = 'principal-l144';
const savedDemo = process.env.REPORT_DEMO_DATA;
const apps: FastifyInstance[] = [];

beforeAll(() => {
  process.env.REPORT_DEMO_DATA = '1';
});
afterAll(() => {
  if (savedDemo === undefined) delete process.env.REPORT_DEMO_DATA;
  else process.env.REPORT_DEMO_DATA = savedDemo;
});
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

/** Blob store that records which keys still exist. */
class TrackingBlobStore extends InMemoryReportBlobStore {
  readonly live = new Set<string>();
  override async put(key: string, bytes: Buffer): Promise<void> {
    this.live.add(key);
    await super.put(key, bytes);
  }
  override async delete(key: string): Promise<void> {
    this.live.delete(key);
    await super.delete(key);
  }
}

/** Fails the step that marks a run completed (both the old and the new path). */
class FailingCompletionStore extends InMemoryReportStore {
  override async updateRun(
    tenantId: string,
    id: string,
    patch: Parameters<InMemoryReportStore['updateRun']>[2],
  ) {
    if (patch.status === 'completed') throw new Error('injected completion failure');
    return super.updateRun(tenantId, id, patch);
  }
  override async completeRun(): Promise<ReportRunRecord | null> {
    throw new Error('injected completion failure');
  }
}

function staleRun(createdAt: Date): ReportRunRecord {
  return {
    id: '00000000-0000-4000-8000-0000000144aa',
    tenantId: TENANT,
    scheduleId: null,
    artifactId: null,
    reportKey: 'students_roster',
    format: 'csv',
    source: 'manual',
    status: 'running',
    sha256: null,
    objectKey: null,
    sizeBytes: null,
    error: null,
    createdAt,
    completedAt: null,
  };
}

async function routeApp(store: InMemoryReportStore): Promise<FastifyInstance> {
  const app = Fastify();
  apps.push(app);
  app.decorateRequest('user', undefined);
  app.addHook('onRequest', async (request) => {
    (request as typeof request & { user: unknown }).user = {
      sub: ACTOR,
      tenantId: TENANT,
      roles: [{ roleId: 'principal', roleName: 'principal' }],
    };
  });
  await app.register(reportCataloguePlugin, {
    store,
    blobStore: new InMemoryReportBlobStore(),
    disableScheduler: true,
  });
  await app.ready();
  return app;
}

describe('PRC-L144 report generation durability', () => {
  it('a failed completion leaves no artifact row and no blob, and fails the run', async () => {
    const store = new FailingCompletionStore();
    const blobs = new TrackingBlobStore();
    const service = new CatalogueService(store, blobs);
    await expect(
      service.generate(TENANT, ACTOR, { reportKey: 'students_roster', format: 'csv' }),
    ).rejects.toThrow('injected completion failure');
    expect(await store.listArtifacts(TENANT)).toEqual([]);
    expect([...blobs.live]).toEqual([]);
    const [run] = await store.listRuns(TENANT);
    expect(run).toMatchObject({ status: 'failed', artifactId: null });
  });

  it('a retry with the same Idempotency-Key returns the first run (one run, one artifact)', async () => {
    const store = new InMemoryReportStore();
    const service = new CatalogueService(store, new InMemoryReportBlobStore());
    const input = { reportKey: 'students_roster', format: 'csv' };
    const first = await service.generate(TENANT, ACTOR, input, { idempotencyKey: 'k-1' });
    const second = await service.generate(TENANT, ACTOR, input, { idempotencyKey: 'k-1' });
    expect(second.run.id).toBe(first.run.id);
    expect(second.artifact.id).toBe(first.artifact.id);
    expect(second.replayed).toBe(true);
    expect(await store.listRuns(TENANT)).toHaveLength(1);
    expect(await store.listArtifacts(TENANT)).toHaveLength(1);
  });

  it('the same key with a different request is refused; another actor is independent', async () => {
    const store = new InMemoryReportStore();
    const service = new CatalogueService(store, new InMemoryReportBlobStore());
    await service.generate(
      TENANT,
      ACTOR,
      { reportKey: 'students_roster', format: 'csv' },
      { idempotencyKey: 'k-2' },
    );
    await expect(
      service.generate(
        TENANT,
        ACTOR,
        { reportKey: 'students_roster', format: 'xlsx' },
        { idempotencyKey: 'k-2' },
      ),
    ).rejects.toMatchObject({ statusCode: 409 });
    const other = await service.generate(
      TENANT,
      'another-actor',
      { reportKey: 'students_roster', format: 'csv' },
      { idempotencyKey: 'k-2' },
    );
    expect(other.replayed).toBeUndefined();
    expect(await store.listRuns(TENANT)).toHaveLength(2);
  });

  it('the scheduler sweep fails a run stuck in running past the stale window', async () => {
    const store = new InMemoryReportStore();
    const service = new CatalogueService(store, new InMemoryReportBlobStore());
    const now = new Date('2026-12-10T10:00:00Z');
    await store.insertRun(staleRun(new Date(now.getTime() - REPORT_RUN_STALE_MS - 1_000)));
    await store.insertRun({
      ...staleRun(new Date(now.getTime() - 60_000)),
      id: '00000000-0000-4000-8000-0000000144bb',
    });
    await service.tickDueSchedules(now);
    const runs = await store.listRuns(TENANT);
    expect(runs.find((r) => r.id.endsWith('44aa'))).toMatchObject({
      status: 'failed',
      error: REPORT_RUN_STALE_ERROR,
    });
    expect(runs.find((r) => r.id.endsWith('44bb'))).toMatchObject({ status: 'running' });
  });

  it('POST /reports/generate honours Idempotency-Key (201 then 200 replay; bad key 400)', async () => {
    const store = new InMemoryReportStore();
    const app = await routeApp(store);
    const send = (key: string) =>
      app.inject({
        method: 'POST',
        url: '/reports/generate',
        headers: { 'idempotency-key': key },
        payload: { reportKey: 'students_roster', format: 'CSV' },
      });
    const first = await send('route-key-1');
    expect(first.statusCode).toBe(201);
    const second = await send('route-key-1');
    expect(second.statusCode).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json().id).toBe(first.json().id);
    expect(await store.listRuns(TENANT)).toHaveLength(1);
    expect((await send('bad key with spaces')).statusCode).toBe(400);
  });
});
