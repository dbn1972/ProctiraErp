/**
 * Fastify Student Plugin
 *
 * Registers student, enrollment, and bulk-import routes on a Fastify instance
 * (G-701: enrollment + import were previously exported but never mounted).
 * Provides the student service as a decorator for other plugins to use.
 */
import type { QueueAdapter } from '@proctira/queue-abstraction';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import {
  createLifecycleCertificateRepository,
  LifecycleCertificateService,
  registerLifecycleCertificateRoutes,
  type LifecycleCertificateRepository,
} from './certificates/index.js';
import { createEnrollmentRepository } from './enrollment/create-enrollment-repository.js';
import type { EnrollmentRepository } from './enrollment/enrollment-repository.js';
import { registerEnrollmentRoutes } from './enrollment/enrollment-routes.js';
import { EnrollmentService } from './enrollment/enrollment-service.js';
import { CoreRepositoryImportAdapter } from './import/core-repository-import-adapter.js';
import { registerImportRoutes } from './import/import-routes.js';
import { ImportService } from './import/import-service.js';
import { InMemoryImportQueue } from './import/in-memory-import-queue.js';
import { createImportProgressStoreFromEnv } from './import/progress-store.js';
import {
  createStudentImportWorker,
  type StudentImportWorker,
} from './import/student-import-worker.js';
import type { ImportProgressStore, ImportQueue } from './import/types.js';
import { registerStudentRoutes } from './routes.js';
import type { StudentPortalBinding, TeacherStudentScope } from './student-portal-access.js';
import type { StudentRepository } from './student-repository.js';
import { StudentService, type AssertDestructiveDeleteAllowed } from './student-service.js';
import { getBoundAttendanceHeatmapSource } from './students-360/attendance-bridge.js';
import { createStudentBlobStore, type StudentBlobStore } from './students-360/blob-store.js';
import { createStudents360Store } from './students-360/create-store.js';
import {
  registerStudents360Routes,
  type Students360AccessAuditSink,
} from './students-360/routes.js';
import { Students360Service, type AttendanceHeatmapSource } from './students-360/service.js';
import type { Students360Store } from './students-360/store.js';

/**
 * Options for the student plugin.
 */
export interface StudentPluginOptions {
  /** Student repository implementation */
  repository: StudentRepository;
  /** Route prefix for students (default: '/students') */
  prefix?: string;
  /** Enrollment repository (default: Pg when DATABASE_URL, else in-memory) */
  enrollmentRepository?: EnrollmentRepository;
  /** Route prefix for enrollments (default: '/enrollments') */
  enrollmentPrefix?: string;
  /** Import job queue (default: in-process queue) */
  importQueue?: ImportQueue;
  /** PRC-H092: progress store for the in-process fallback queue (default: env). */
  importProgressStore?: ImportProgressStore;
  /**
   * PRC-H092: dedicated queue adapter the in-process student-import worker
   * consumes from (started onReady, stopped onClose). A durable `importQueue`
   * without a worker queue falls back to in-process processing.
   */
  importWorkerQueue?: QueueAdapter;
  /** Set false to skip enrollment + import routes (unit tests of student routes only) */
  registerEnrollmentAndImport?: boolean;
  /** G-914 persistence (default: Pg when DATABASE_URL, else in-memory) */
  students360Store?: Students360Store;
  /** G-914 photo blobs (default: S3/MinIO when bucket set, else local disk) */
  studentBlobStore?: StudentBlobStore;
  /** G-914 heatmap source (default: lazy `fastify.attendanceService`) */
  attendanceHeatmap?: AttendanceHeatmapSource;
  /** W2-REC-01 lifecycle certificates store */
  lifecycleCertificateRepository?: LifecycleCertificateRepository;
  /**
   * W1-SEC-06 — privacy legal-hold gate for soft-delete / merge.
   * Production gateway should always wire PrivacyService.
   */
  assertDestructiveDeleteAllowed?: AssertDestructiveDeleteAllowed;
  /**
   * PRC-C010/C011 — portal ownership binding (guardian/parent → children, student → self).
   * When omitted, portal roles are denied on student read + students-360 routes (fail closed).
   */
  studentBinding?: StudentPortalBinding;
  /**
   * PRC-M121 — teacher → taught-students lookup for discipline records. When omitted,
   * teacher-only roles are denied discipline (fail closed).
   */
  teacherStudentScope?: TeacherStudentScope;
  /**
   * AIT-T10-006 — audit sink for id-card PDF exports. When set, every export writes an audit
   * row before the PDF is sent (503 when the write fails).
   */
  studentAccessAuditSink?: Students360AccessAuditSink | null;
}

// Extend Fastify types
declare module 'fastify' {
  interface FastifyInstance {
    studentService: StudentService;
    enrollmentService: EnrollmentService;
    studentImportService?: ImportService;
    studentImportWorker?: StudentImportWorker;
  }
}

/**
 * Fastify plugin that registers the student service and routes.
 */
export const studentPlugin = fp(
  async function studentPluginImpl(fastify: FastifyInstance, options: StudentPluginOptions) {
    const {
      repository,
      prefix = '/students',
      enrollmentPrefix = '/enrollments',
      registerEnrollmentAndImport = true,
    } = options;

    const enrollmentRepository = options.enrollmentRepository ?? createEnrollmentRepository();

    const studentService = new StudentService(
      repository,
      async ({ tenantId, fromStudentId, toStudentId }) => {
        const listed = await enrollmentRepository.listEnrollments(
          tenantId,
          { studentId: fromStudentId },
          { page: 1, pageSize: 500 },
        );
        let moved = 0;
        for (const row of listed.data) {
          const updated = await enrollmentRepository.updateEnrollment(row.id, tenantId, {
            studentId: toStudentId,
          });
          if (updated) moved += 1;
        }
        return moved;
      },
      options.assertDestructiveDeleteAllowed,
    );
    fastify.decorate('studentService', studentService);

    await registerStudentRoutes(fastify, {
      studentService,
      prefix,
      studentBinding: options.studentBinding,
    });

    const lifecycleCertService = new LifecycleCertificateService(
      options.lifecycleCertificateRepository ?? createLifecycleCertificateRepository(),
      {
        // AIT-T04-008: transfer / leaving certificates need the enrolment to have ended.
        // PRT-T10-5: judge by the student's latest enrolment (listEnrollments orders by
        // enrolled_at DESC, created_at DESC; rollover enrols on the target period's start).
        // Rollover leaves the source-year row ENROLLED, so "any ENROLLED row" refused
        // students who graduated after an earlier promotion.
        async hasActiveEnrollment(tenantId, studentId) {
          const latest = await enrollmentRepository.listEnrollments(
            tenantId,
            { studentId },
            { page: 1, pageSize: 1 },
          );
          return latest.data[0]?.status === 'ENROLLED';
        },
      },
    );
    await registerLifecycleCertificateRoutes(fastify, {
      service: lifecycleCertService,
      prefix,
    });

    const attendanceHeatmap: AttendanceHeatmapSource = options.attendanceHeatmap ?? {
      async listStudentAttendanceInRange(tenantId, studentId, startDate, endDate) {
        const att =
          (fastify as FastifyInstance & { attendanceService?: AttendanceHeatmapSource })
            .attendanceService ?? getBoundAttendanceHeatmapSource();
        if (!att?.listStudentAttendanceInRange) return [];
        return att.listStudentAttendanceInRange(tenantId, studentId, startDate, endDate);
      },
    };
    const student360Service = new Students360Service({
      students: repository,
      store: options.students360Store ?? createStudents360Store(),
      blobs: options.studentBlobStore ?? createStudentBlobStore(),
      attendance: attendanceHeatmap,
    });
    await registerStudents360Routes(fastify, {
      service: student360Service,
      prefix,
      studentBinding: options.studentBinding,
      teacherStudentScope: options.teacherStudentScope,
      accessAuditSink: options.studentAccessAuditSink ?? null,
    });

    if (!registerEnrollmentAndImport) return;

    const enrollmentService = new EnrollmentService(enrollmentRepository);
    fastify.decorate('enrollmentService', enrollmentService);
    await registerEnrollmentRoutes(fastify, {
      enrollmentService,
      prefix: enrollmentPrefix,
    });

    const durable = Boolean(options.importQueue && options.importWorkerQueue);
    if (options.importQueue && !options.importWorkerQueue) {
      fastify.log.warn('student import queue configured without a consumer; processing in-process');
    }
    // PRC-H092: without a durable consumer, process queued imports in-process
    // (setImmediate) so async / >1000-row imports reach a terminal status.
    const importQueue: ImportQueue = durable
      ? options.importQueue!
      : new InMemoryImportQueue(
          (tenantId, jobId, fileBuffer, importOptions) => {
            setImmediate(() => {
              importService
                .processQueuedImport(tenantId, jobId, fileBuffer, importOptions)
                .catch((err: unknown) => {
                  fastify.log.error({ err, tenantId, jobId }, 'in-process student import failed');
                });
            });
          },
          // PRC-H092: persisted (Redis) progress so polls on other instances agree.
          options.importProgressStore ?? createImportProgressStoreFromEnv(),
        );
    const importService: ImportService = new ImportService({
      studentRepository: new CoreRepositoryImportAdapter(repository),
      importQueue,
    });
    fastify.decorate('studentImportService', importService);
    if (durable) {
      const worker = createStudentImportWorker({
        queue: options.importWorkerQueue!,
        processor: importService,
        logger: {
          info: (obj, msg) => fastify.log.info(obj, msg),
          error: (obj, msg) => fastify.log.error(obj, msg),
        },
      });
      fastify.decorate('studentImportWorker', worker);
      fastify.addHook('onReady', async () => {
        await worker.start();
      });
      fastify.addHook('onClose', async () => {
        await worker.stop();
      });
    }
    await registerImportRoutes(fastify, { importService, prefix });
  },
  {
    name: '@proctira/backend-student',
    fastify: '5.x',
    dependencies: [],
  },
);
