/**
 * PRT-T01-6 — a report-card job left in `processing` whose broker message is
 * gone must not stay `processing` forever. T1 `rcwave` left two jobs
 * `processing` for 68 h with an empty queue and bound consumers.
 *
 * Path reproduced here (root cause): attempt N claims the job, fails, and the
 * `failed` status write itself fails (pool/statement timeout), so the row keeps
 * `processing`. The broker redelivers; the claim CAS refuses a fresh
 * `processing` row, the handler returns, and the message is acked. Nothing
 * re-dispatches the row afterwards.
 */
import { describe, expect, it, vi } from 'vitest';
import { v4 as uuidv4 } from 'uuid';
import {
  InMemoryAssessmentItemRepository,
  InMemoryGradingSchemeRepository,
} from './in-memory-repository.js';
import {
  InMemoryInstitutionBrandingRepository,
  InMemoryReportCardJobRepository,
  InMemoryReportCardTemplateRepository,
  InMemoryTeacherCommentRepository,
} from './in-memory-report-card-repository.js';
import { InMemoryAssessmentResultRepository } from './in-memory-result-repository.js';
import { ReportCardService, type TaskQueuePublisher } from './report-card-service.js';
import { createReportCardWorker } from './report-card-worker.js';
import { ResultService } from './result-service.js';
const STALE_MS = 60_000;
async function setup() {
  const jobRepo = new InMemoryReportCardJobRepository();
  const templateRepo = new InMemoryReportCardTemplateRepository();
  const itemRepo = new InMemoryAssessmentItemRepository();
  const resultRepo = new InMemoryAssessmentResultRepository();
  const published: Array<{ id: string; tenantId: string }> = [];
  const publisher: TaskQueuePublisher = {
    async publish(task) {
      published.push({ id: task.id, tenantId: task.tenantId });
    },
  };
  const service = new ReportCardService(
    templateRepo,
    new InMemoryTeacherCommentRepository(),
    new InMemoryInstitutionBrandingRepository(),
    jobRepo,
    new ResultService(resultRepo, itemRepo, new InMemoryGradingSchemeRepository()),
    itemRepo,
    publisher,
    null,
    { resultRepository: resultRepo, staleProcessingMs: STALE_MS },
  );
  return { service, jobRepo, templateRepo, published };
}
async function queuedJob(
  service: ReportCardService,
  templateRepo: InMemoryReportCardTemplateRepository,
  tenantId: string,
) {
  const template = await templateRepo.create({
    id: uuidv4(),
    tenantId,
    name: 'T',
    templateContent: '<title>x</title>',
    isDefault: true,
    includeComments: false,
    includeLogo: false,
    includeGradeSummary: true,
  });
  return service.queueReportCardGeneration(tenantId, {
    studentId: uuidv4(),
    academicPeriodId: uuidv4(),
    institutionId: uuidv4(),
    templateId: template.id,
  } as never);
}
describe('PRT-T01-6 stale `processing` report-card jobs', () => {
  it('reproduces the stuck row: failed-status write fails, redelivery is a silent no-op', async () => {
    const { service, jobRepo, templateRepo } = await setup();
    const tenantId = uuidv4();
    const job = await queuedJob(service, templateRepo, tenantId);
    const realUpdate = jobRepo.updateStatus.bind(jobRepo);
    const spy = vi.spyOn(jobRepo, 'updateStatus').mockImplementationOnce(async () => {
      throw new Error('timeout exceeded when trying to connect');
    });
    // No directory configured: the attempt fails, then the `failed` write fails too.
    await expect(
      service.processReportCardJob(tenantId, job.id, { rethrowRetryable: true }),
    ).rejects.toThrow(/timeout exceeded/);
    spy.mockImplementation(realUpdate);
    // Broker redelivery: the claim refuses a fresh `processing` row; resolves (ack).
    const redelivered = await service.processReportCardJob(tenantId, job.id, {
      rethrowRetryable: true,
    });
    expect(redelivered.status).toBe('processing');
    expect((await jobRepo.findById(job.id, tenantId))?.status).toBe('processing');
  });
  it('the sweep moves an abandoned processing job to a claimable state and re-dispatches it once', async () => {
    const { service, jobRepo, templateRepo, published } = await setup();
    const tenantA = uuidv4();
    const tenantB = uuidv4();
    const stuck = await queuedJob(service, templateRepo, tenantA);
    const fresh = await queuedJob(service, templateRepo, tenantB);
    // Both claimed by a worker; `stuck` was last touched before the stale window.
    await jobRepo.claimForProcessing(stuck.id, tenantA, new Date());
    await jobRepo.claimForProcessing(fresh.id, tenantB, new Date());
    const rows = (jobRepo as unknown as { jobs: Array<{ id: string; updatedAt: Date }> }).jobs;
    rows.find((r) => r.id === stuck.id)!.updatedAt = new Date(Date.now() - 2 * STALE_MS);
    published.length = 0;
    const r = await service.reclaimStaleProcessingJobsAllTenants();
    expect(r).toEqual({ tenants: 1, reclaimed: 1, failedTenants: [] });
    expect(published).toEqual([{ id: stuck.id, tenantId: tenantA }]);
    const after = await jobRepo.findById(stuck.id, tenantA);
    expect(after?.status).toBe('failed');
    expect(after?.errorMessage).toMatch(/abandoned/i);
    expect((await jobRepo.findById(fresh.id, tenantB))?.status).toBe('processing');
    // The re-dispatched delivery claims it again.
    expect(
      await jobRepo.claimForProcessing(stuck.id, tenantA, new Date(Date.now() - STALE_MS)),
    ).toMatchObject({ status: 'processing' });
    // A second sweep inside the window does nothing (no duplicate dispatch).
    published.length = 0;
    expect((await service.reclaimStaleProcessingJobsAllTenants()).reclaimed).toBe(0);
    expect(published).toEqual([]);
  });
  it('the worker runs the sweep on start and on its interval, and stops it on stop()', async () => {
    vi.useFakeTimers();
    try {
      const sweep = vi.fn(async () => ({ tenants: 0, reclaimed: 0, failedTenants: [] }));
      const queue = {
        isConnected: () => true,
        connect: async () => undefined,
        disconnect: async () => undefined,
        consume: async () => undefined,
      };
      const worker = createReportCardWorker({
        queue: queue as never,
        processor: {
          processReportCardJob: async () => undefined,
          reclaimStaleProcessingJobsAllTenants: sweep,
        },
        staleSweepIntervalMs: 1_000,
      });
      await worker.start();
      expect(sweep).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sweep).toHaveBeenCalledTimes(4);
      await worker.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sweep).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
