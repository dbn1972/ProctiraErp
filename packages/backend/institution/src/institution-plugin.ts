/**
 * Fastify Institution Plugin
 *
 * Registers institution routes and service on a Fastify instance.
 * Provides the institution service as a decorator for other plugins to use.
 * Also registers area hierarchy routes for geographic area management.
 *
 * G-901: also mounts the academics sub-domains that were previously defined in
 * this package but unreachable through the gateway — academic periods, grades,
 * classes, subjects / institution-subjects and the infrastructure hierarchy.
 * Pass `academics: false` to opt out (e.g. a standalone institution-only boot).
 */
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import {
  AcademicCalendarService,
  type RolloverExtras,
} from './academic-calendar/calendar-service.js';
import { registerAcademicCalendarRoutes } from './academic-calendar/routes.js';
import { registerAcademicPeriodRoutes } from './academic-period/academic-period-routes.js';
import { AcademicPeriodService } from './academic-period/academic-period-service.js';
import { createAcademicsDeps, type AcademicsDeps } from './academics-factory.js';
import { registerAreaHierarchyRoutes } from './area-hierarchy/area-hierarchy.routes.js';
import type { AreaHierarchyDbClient } from './area-hierarchy/area-hierarchy.service.js';
import { AreaHierarchyService } from './area-hierarchy/area-hierarchy.service.js';
import { registerClassRoutes } from './education/class-routes.js';
import { ClassService } from './education/class-service.js';
import { registerGradeRoutes } from './education/grade-routes.js';
import { GradeService } from './education/grade-service.js';
import { registerSubjectRoutes } from './education/subject-routes.js';
import { SubjectService } from './education/subject-service.js';
import { registerInfrastructureRoutes } from './infrastructure/routes.js';
import { InfrastructureService } from './infrastructure/service.js';
import type { InstitutionRepository } from './institution-repository.js';
import { InstitutionService, type ActiveStaffAssignmentCount } from './institution-service.js';
import { registerInstitutionRoutes } from './routes.js';
import { tenantContext } from './tenant-context.js';

/**
 * Options for the institution plugin.
 */
export interface InstitutionPluginOptions {
  /** World-class year rollover fee/timetable/LMS/audit hooks. */
  rolloverExtras?: RolloverExtras;
  /** Institution repository implementation */
  repository: InstitutionRepository;
  /**
   * PRC-L323: staff-owned count of active staff assignments at an institution,
   * used by the deactivation guard (wired by the gateway from the staff domain).
   */
  countActiveStaffAssignments?: ActiveStaffAssignmentCount;
  /** Database client for area hierarchy operations (optional - if not provided, area routes are not registered) */
  areaHierarchyDb?: AreaHierarchyDbClient;
  /** Route prefix for institutions (default: '/institutions') */
  prefix?: string;
  /** Route prefix for areas (default: '/areas') */
  areaPrefix?: string;
  /**
   * G-901 — mount academic periods / grades / classes / subjects /
   * infrastructure. Defaults to `true`. Provide an {@link AcademicsDeps}
   * object to inject persistence (tests), or `false` to skip.
   */
  academics?: boolean | AcademicsDeps;
  /** Prefixes for the academics routes (defaults shown). */
  academicsPrefixes?: Partial<{
    academicPeriods: string;
    grades: string;
    classes: string;
    subjects: string;
    institutionSubjects: string;
    infrastructure: string;
  }>;
}

// Extend Fastify types
declare module 'fastify' {
  interface FastifyInstance {
    institutionService: InstitutionService;
    areaHierarchyService?: AreaHierarchyService;
    academicPeriodService?: AcademicPeriodService;
    academicCalendarService?: AcademicCalendarService;
    infrastructureService?: InfrastructureService;
  }
}

/**
 * Fastify plugin that registers the institution service and routes.
 * Optionally registers area hierarchy routes if areaHierarchyDb is provided.
 */
export const institutionPlugin = fp(
  async function institutionPluginImpl(
    fastify: FastifyInstance,
    options: InstitutionPluginOptions,
  ) {
    const {
      repository,
      areaHierarchyDb,
      prefix = '/institutions',
      areaPrefix = '/areas',
      academics = true,
      academicsPrefixes = {},
    } = options;

    // Request-scoped tenant for stores whose contract has no tenant argument
    // (infrastructure, the tenant-bound Prisma behind the area hierarchy and
    // academics). Callback-style hook so `run` wraps the rest of the request
    // lifecycle, mirroring @fastify/request-context.
    // PRC-L325 (topic 4 option A): the tenant is only `request.tenantId`, which
    // the gateway's tenant plugin resolves from the verified token or a
    // verified host mapping; there is no `request.user.tenantId` fallback. The
    // value is read on each access, not captured once at onRequest, so a later
    // hook that re-resolves the tenant is seen by every query. Registered before
    // any route so the area hierarchy has a tenant even with `academics: false`.
    fastify.addHook('onRequest', (request, _reply, done) => {
      tenantContext.run(
        {
          get tenantId() {
            return (request as { tenantId?: string }).tenantId || undefined;
          },
        },
        done,
      );
    });
    // Create institution service instance
    const institutionService = new InstitutionService(repository, {
      countActiveStaffAssignments: options.countActiveStaffAssignments,
    });

    // Decorate fastify with the institution service
    fastify.decorate('institutionService', institutionService);

    // Register institution routes
    await registerInstitutionRoutes(fastify, {
      institutionService,
      prefix,
    });

    // Register area hierarchy routes if db client is provided
    if (areaHierarchyDb) {
      const areaHierarchyService = new AreaHierarchyService(areaHierarchyDb);
      fastify.decorate('areaHierarchyService', areaHierarchyService);

      await registerAreaHierarchyRoutes(fastify, {
        areaHierarchyService,
        prefix: areaPrefix,
      });
    }

    if (academics === false) return;

    const deps: AcademicsDeps =
      academics === true ? createAcademicsDeps({ institutionRepository: repository }) : academics;
    // PRC-L121: fail registration (startup) when required academics tables are missing.
    if (deps.ready) await deps.ready();

    const academicPeriodService = new AcademicPeriodService({ prisma: deps.prisma });
    fastify.decorate('academicPeriodService', academicPeriodService);
    await registerAcademicPeriodRoutes(fastify, {
      service: academicPeriodService,
      prefix: academicsPrefixes.academicPeriods ?? '/academic-periods',
    });

    const academicCalendarService = new AcademicCalendarService({
      prisma: deps.prisma,
      store: deps.calendarStore,
      rolloverExtras: options.rolloverExtras,
      institutionRepository: repository,
    });
    fastify.decorate('academicCalendarService', academicCalendarService);
    await registerAcademicCalendarRoutes(fastify, {
      service: academicCalendarService,
      prefix: academicsPrefixes.academicPeriods ?? '/academic-periods',
    });

    await registerGradeRoutes(fastify, {
      service: new GradeService({ prisma: deps.prisma }),
      prefix: academicsPrefixes.grades ?? '/grades',
    });

    await registerClassRoutes(fastify, {
      service: new ClassService({ prisma: deps.prisma }),
      prefix: academicsPrefixes.classes ?? '/classes',
    });

    await registerSubjectRoutes(fastify, {
      service: new SubjectService({ prisma: deps.prisma }),
      subjectPrefix: academicsPrefixes.subjects ?? '/subjects',
      institutionSubjectPrefix: academicsPrefixes.institutionSubjects ?? '/institution-subjects',
    });

    const infrastructureService = new InfrastructureService({
      store: deps.infrastructureStore,
      conditionStore: deps.conditionStore,
      institutionRepository: repository,
    });
    fastify.decorate('infrastructureService', infrastructureService);
    await registerInfrastructureRoutes(fastify, {
      infrastructureService,
      prefix: academicsPrefixes.infrastructure ?? '/infrastructure',
    });
  },
  {
    name: '@proctira/backend-institution',
    fastify: '5.x',
    dependencies: [],
  },
);
