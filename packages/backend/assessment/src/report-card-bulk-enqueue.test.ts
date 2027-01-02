/**
 * PRT-T01-4 — a bulk report-card request must not do one insert and one
 * awaited broker confirm per student inside the request. With 500 students and
 * a ~60 ms round trip that exceeded the 60 s ingress read timeout, so clients
 * got 504 while the server kept creating jobs (T1 `rcwave`, partial batches).
 */
import { describe, expect, it } from 'vitest';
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
import type { ReportCardJobEntity } from './report-card-repository.js';
import { ReportCardService, type TaskQueuePublisher } from './report-card-service.js';
import { ResultService } from './result-service.js';
const TENANT = uuidv4();
const PERIOD = uuidv4();
const INSTITUTION = uuidv4();
/** Job repository that counts write round trips. */
class CountingJobRepository extends InMemoryReportCardJobRepository {
  singleCreates = 0;
  batchCreates = 0;
  override async create(
    data: Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>,
  ): Promise<ReportCardJobEntity> {
    this.singleCreates += 1;
    return super.create(data);
  }
  override async createMany(
    rows: ReadonlyArray<Omit<ReportCardJobEntity, 'createdAt' | 'updatedAt' | 'completedAt'>>,
  ): Promise<ReportCardJobEntity[]> {
    this.batchCreates += 1;
    return super.createMany(rows);
  }
}
/** Publisher with a fixed confirm latency that records overlap. */
function slowPublisher(latencyMs: number, failIds: Set<string> = new Set()) {
  const state = { inFlight: 0, maxInFlight: 0, published: [] as string[] };
  const publisher: TaskQueuePublisher = {
    async publish(task) {
      state.inFlight += 1;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      await new Promise((r) => setTimeout(r, latencyMs));
      state.inFlight -= 1;
      if (failIds.has(task.id)) throw new Error('broker nack');
      state.published.push(task.id);
    },
  };
  return { publisher, state };
}
async function setup(publisher: TaskQueuePublisher) {
  const jobRepo = new CountingJobRepository();
  const templateRepo = new InMemoryReportCardTemplateRepository();
  const itemRepo = new InMemoryAssessmentItemRepository();
  const resultRepo = new InMemoryAssessmentResultRepository();
  const warnings: Array<Record<string, unknown>> = [];
  const service = new ReportCardService(
    templateRepo,
    new InMemoryTeacherCommentRepository(),
    new InMemoryInstitutionBrandingRepository(),
    jobRepo,
    new ResultService(resultRepo, itemRepo, new InMemoryGradingSchemeRepository()),
    itemRepo,
    publisher,
    null,
    {
      resultRepository: resultRepo,
      logger: { warn: (obj) => warnings.push(obj), error: () => undefined },
    },
  );
  await service.createTemplate(TENANT, {
    name: 'T',
    templateContent: '<title>Card</title>',
    isDefault: true,
  } as never);
  return { service, jobRepo, warnings };
}
describe('PRT-T01-4 bulk report-card enqueue', () => {
  it('inserts the batch in one statement and overlaps the broker confirms', async () => {
    const { publisher, state } = slowPublisher(20);
    const { service, jobRepo } = await setup(publisher);
    const studentIds = Array.from({ length: 200 }, () => uuidv4());
    const started = Date.now();
    const result = await service.queueBulkReportCardGeneration(TENANT, {
      studentIds,
      academicPeriodId: PERIOD,
      institutionId: INSTITUTION,
    } as never);
    const elapsedMs = Date.now() - started;
    expect(result.jobsCreated).toBe(200);
    expect(result.jobs.map((j) => j.studentId)).toEqual(studentIds);
    expect(result.jobs.every((j) => j.status === 'queued')).toBe(true);
    expect(jobRepo.batchCreates).toBe(1);
    expect(jobRepo.singleCreates).toBe(0);
    expect(new Set(state.published)).toEqual(new Set(result.jobs.map((j) => j.id)));
    expect(state.maxInFlight).toBeGreaterThan(1);
    // Sequential confirms would take 200 x 20 ms = 4 s.
    expect(elapsedMs).toBeLessThan(2_000);
  });
  it('a failed publish leaves that job queued for reclaim and does not fail the batch', async () => {
    const { service, jobRepo, warnings } = await setup({ publish: async () => undefined });
    const studentIds = Array.from({ length: 5 }, () => uuidv4());
    // First pass to learn ids is not possible up front; fail every publish instead.
    const failing = slowPublisher(1);
    (service as unknown as { taskQueuePublisher: TaskQueuePublisher }).taskQueuePublisher = {
      publish: async (task) => {
        await failing.publisher.publish(task);
        throw new Error('broker nack');
      },
    };
    const result = await service.queueBulkReportCardGeneration(TENANT, {
      studentIds,
      academicPeriodId: PERIOD,
      institutionId: INSTITUTION,
    } as never);
    expect(result.jobsCreated).toBe(5);
    expect(warnings).toHaveLength(5);
    expect((await jobRepo.listByStatus(TENANT, 'queued')).length).toBe(5);
  });
});
