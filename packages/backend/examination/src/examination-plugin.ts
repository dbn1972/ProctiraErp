/**
 * Fastify Examination Plugin
 *
 * Registers examination routes and service on a Fastify instance.
 * Provides the examination service as a decorator for other plugins to use.
 *
 * Requirements:
 * - 10.1: Examination CRUD with subjects, centers, sessions, scheduling
 * - 10.4: Result publication with grade calculation within 30 seconds
 * - 10.5: Handle incomplete result data gracefully
 * - 10.6: Generate examination documents as PDF within 60 seconds per batch of 500
 * - 10.7: 1–10 grading schemes per examination with pass thresholds
 * - 10.8: Result analysis with breakdowns by subject, center, gender, area
 */
import type { OutboxStore } from '@proctira/queue-abstraction';
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import { DocumentGenerationService } from './document-generation-service.js';
import type { DocumentTaskQueue, DocumentBlobStore } from './document-generation-service.js';
import type { DocumentRepository } from './document-repository.js';
import { registerDocumentRoutes } from './document-routes.js';
import type { ExaminationRepository } from './examination-repository.js';
import { ExaminationService } from './examination-service.js';
import type { ExaminationServiceOptions } from './examination-service.js';
import { registerExamOpsRoutes } from './ops-routes.js';
import { ExamOpsService } from './ops-service.js';
import type { ExamOpsStore } from './ops-store.js';
import type { PdfGenerator } from './pdf-generator.js';
import { createDocumentBlobStore } from './pg-document-blob-store.js';
import { ResultPublicationService } from './result-publication-service.js';
import type { ResultRepository } from './result-repository.js';
import { registerResultRoutes } from './result-routes.js';
import { registerExaminationRoutes } from './routes.js';

/**
 * Options for the examination plugin.
 */
export interface ExaminationPluginOptions {
  /** Examination repository implementation */
  repository: ExaminationRepository;
  /** Result repository implementation (optional — required for result publication features) */
  resultRepository?: ResultRepository;
  /** Document repository implementation (optional — required for document generation features) */
  documentRepository?: DocumentRepository;
  /** PDF generator implementation (optional — required for document generation features) */
  pdfGenerator?: PdfGenerator;
  /**
   * PRC-H052: durable blob store for generated document PDFs. Optional; when
   * omitted a Postgres-backed store is used if DATABASE_URL is set, else (non
   * production only) a bounded in-memory store.
   */
  documentBlobStore?: DocumentBlobStore;
  /** Document task queue implementation (optional — legacy dual-write; prefer outboxStore) */
  documentTaskQueue?: DocumentTaskQueue;
  /** W2-JOB-04 transactional outbox (job + outbox same TX; relay publishes) */
  outboxStore?: OutboxStore;
  /** G-908 ops store (sessions / invigilators / seating / double-entry / re-eval) */
  examOpsStore?: ExamOpsStore;
  /** Route prefix for examinations (default: '/examinations') */
  prefix?: string;
  /** Tenant/institution timezone for exam calendar-date rules (PRC-L104). Default 'UTC'. */
  timeZone?: ExaminationServiceOptions['timeZone'];
}

// Extend Fastify types
declare module 'fastify' {
  interface FastifyInstance {
    examinationService: ExaminationService;
    resultPublicationService?: ResultPublicationService;
    documentGenerationService?: DocumentGenerationService;
    examOpsService?: ExamOpsService;
  }
}

/**
 * Fastify plugin that registers the examination service and routes.
 */
export const examinationPlugin = fp(
  async function examinationPluginImpl(
    fastify: FastifyInstance,
    options: ExaminationPluginOptions,
  ) {
    const {
      repository,
      resultRepository,
      documentRepository,
      pdfGenerator,
      documentTaskQueue,
      outboxStore,
      examOpsStore,
      prefix = '/examinations',
      timeZone,
    } = options;

    // Create examination service instance
    const examinationService = new ExaminationService(repository, resultRepository, { timeZone });

    // Decorate fastify with the examination service
    fastify.decorate('examinationService', examinationService);

    // Register examination routes
    await registerExaminationRoutes(fastify, {
      examinationService,
      prefix,
    });

    // Register result publication service and routes if result repository is provided
    // PRC-H057: ops (double-entry / re-evaluation) and result publication share
    // candidate results; ops write final marks back and publication is gated
    // on unresolved variances.
    let resultPublicationService: ResultPublicationService | undefined;
    let certificateGenerator: DocumentGenerationService | undefined;
    const examOpsService = examOpsStore
      ? new ExamOpsService({
          store: examOpsStore,
          examinations: repository,
          documents: documentRepository,
          results: resultRepository,
          republish: resultRepository
            ? async (tenantId, examinationId) => {
                if (!resultPublicationService) {
                  throw new Error('Result publication service is not initialised');
                }
                return resultPublicationService.publishResults(tenantId, examinationId);
              }
            : undefined,
          // PRC-H057: revised marks after publication -> regenerate that candidate's certificate.
          // `candidateIds` are result-store candidate ids (publication gradeResults key).
          regenerateCertificates:
            documentRepository && pdfGenerator
              ? async (tenantId, examinationId, candidateIds) => {
                  if (!certificateGenerator) {
                    throw new Error('Document generation service is not initialised');
                  }
                  return certificateGenerator.requestGeneration(tenantId, examinationId, {
                    documentType: 'result_certificate',
                    candidateIds,
                  });
                }
              : undefined,
        })
      : undefined;
    if (resultRepository) {
      const publisher = new ResultPublicationService(repository, resultRepository, {
        countUnresolvedVariances: examOpsService
          ? (tenantId, examinationId) =>
              examOpsService.countUnresolvedVariances(tenantId, examinationId)
          : undefined,
        logger: { warn: (obj, msg) => fastify.log.warn(obj, msg) },
      });
      resultPublicationService = publisher;
      fastify.decorate('resultPublicationService', publisher);

      // Encapsulate: result-routes installs a plugin-wide write preHandler.
      await fastify.register(async (scope) => {
        await registerResultRoutes(scope, {
          resultPublicationService: publisher,
          prefix,
        });
      });
    }

    // Register document generation service and routes if document repository and PDF generator are provided
    if (documentRepository && pdfGenerator) {
      // PRC-H052: use a durable (Postgres-backed) blob store so generated PDFs
      // are shared between the API and the worker and survive restarts. Fall
      // back to the bounded in-memory store only outside production; in
      // production an in-memory store would 404 downloads, so fail closed.
      const blobStore = options.documentBlobStore ?? createDocumentBlobStore() ?? undefined;
      if (!blobStore && process.env.NODE_ENV === 'production') {
        throw new Error(
          'PRC-H052: no durable DocumentBlobStore configured (DATABASE_URL unset); ' +
            'refusing to serve examination documents from a process-local store in production.',
        );
      }
      const documentGenerationService = new DocumentGenerationService(
        repository,
        documentRepository,
        pdfGenerator,
        documentTaskQueue,
        blobStore,
        outboxStore,
        {
          logger: { warn: (obj, msg) => fastify.log.warn(obj, msg) },
          // PRC-M232: prefer the durable ops-table sessions over the legacy
          // examination.sessions JSONB column when an ops store is wired.
          sessionSource: examOpsStore
            ? (tenantId, examinationId) => examOpsStore.listSessions(tenantId, examinationId)
            : undefined,
          // AIT-T04-003: certificates only after publication. Without a result
          // repository nothing can be published, so certificates stay refused.
          resultsPublished: resultRepository
            ? async (tenantId, examinationId) =>
                (await resultRepository.getPublicationResult(examinationId, tenantId)) !== null
            : undefined,
        },
      );
      certificateGenerator = documentGenerationService;
      fastify.decorate('documentGenerationService', documentGenerationService);

      // Encapsulate: document-routes installs a plugin-wide `document.generate` preHandler
      // (accepted residual) — must not leak via `fp` onto other domains (W1-SEC-02).
      await fastify.register(async (scope) => {
        await registerDocumentRoutes(scope, {
          documentGenerationService,
          prefix,
        });
      });
    }

    if (examOpsService) {
      fastify.decorate('examOpsService', examOpsService);
      await fastify.register(async (scope) => {
        await registerExamOpsRoutes(scope, { examOpsService, prefix });
      });
    }
  },
  {
    name: '@proctira/backend-examination',
    fastify: '5.x',
    dependencies: [],
  },
);
