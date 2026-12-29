/**
 * Factories for appraisal + training stores (G-717): Postgres when
 * DATABASE_URL is set, otherwise in-memory (refused in production by the
 * persistence policy). P0-05: never fall through to memory when DATABASE_URL is set.
 */
import {
  assertInMemoryFallbackAllowed,
  assertPostgresRepositoryAvailable,
  getSharedPgPool,
} from '@proctira/database';

import type { AppraisalRepository, AppraisalTemplateRepository } from './appraisal-repository.js';
import {
  InMemoryAppraisalRepository,
  InMemoryAppraisalTemplateRepository,
} from './in-memory-appraisal-repository.js';
import {
  InMemoryCertificationRepository,
  InMemoryTrainingAttendanceRepository,
  InMemoryTrainingProgramRepository,
  InMemoryTrainingSessionRepository,
} from './in-memory-training-repository.js';
import { PgAppraisalRepository, PgAppraisalTemplateRepository } from './pg-appraisal-repository.js';
import {
  PgCertificationRepository,
  PgTrainingAttendanceRepository,
  PgTrainingProgramRepository,
  PgTrainingSessionRepository,
} from './pg-training-repository.js';
import { InMemoryStatutoryStore } from './statutory/in-memory-statutory-store.js';
import { PgStatutoryStore } from './statutory/pg-statutory-store.js';
import type { StatutoryStore } from './statutory/statutory-store.js';
import type {
  CertificationRepository,
  TrainingAttendanceRepository,
  TrainingProgramRepository,
  TrainingSessionRepository,
} from './training-repository.js';

export interface AppraisalRepositories {
  templateRepository: AppraisalTemplateRepository;
  appraisalRepository: AppraisalRepository;
}

export interface TrainingRepositories {
  programRepository: TrainingProgramRepository;
  sessionRepository: TrainingSessionRepository;
  attendanceRepository: TrainingAttendanceRepository;
  certificationRepository: CertificationRepository;
}

export function createAppraisalRepositories(): AppraisalRepositories {
  if (process.env.DATABASE_URL?.trim()) {
    const pool = getSharedPgPool();
    assertPostgresRepositoryAvailable('staff-appraisals', pool);
    return {
      templateRepository: new PgAppraisalTemplateRepository(pool),
      appraisalRepository: new PgAppraisalRepository(pool),
    };
  }
  assertInMemoryFallbackAllowed('staff-appraisals');
  return {
    templateRepository: new InMemoryAppraisalTemplateRepository(),
    appraisalRepository: new InMemoryAppraisalRepository(),
  };
}

export function createTrainingRepositories(): TrainingRepositories {
  if (process.env.DATABASE_URL?.trim()) {
    const pool = getSharedPgPool();
    assertPostgresRepositoryAvailable('staff-training', pool);
    return {
      programRepository: new PgTrainingProgramRepository(pool),
      sessionRepository: new PgTrainingSessionRepository(pool),
      attendanceRepository: new PgTrainingAttendanceRepository(pool),
      certificationRepository: new PgCertificationRepository(pool),
    };
  }
  assertInMemoryFallbackAllowed('staff-training');
  return {
    programRepository: new InMemoryTrainingProgramRepository(),
    sessionRepository: new InMemoryTrainingSessionRepository(),
    attendanceRepository: new InMemoryTrainingAttendanceRepository(),
    certificationRepository: new InMemoryCertificationRepository(),
  };
}

/** PR-B6: payroll statutory settings, staff statutory profiles and tax declarations. */
export function createStatutoryStore(): StatutoryStore {
  if (process.env.DATABASE_URL?.trim()) {
    const pool = getSharedPgPool();
    assertPostgresRepositoryAvailable('staff-statutory', pool);
    return new PgStatutoryStore(pool);
  }
  assertInMemoryFallbackAllowed('staff-statutory');
  return new InMemoryStatutoryStore();
}
