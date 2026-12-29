/**
 * Fastify Staff Plugin
 *
 * Registers staff routes and service on a Fastify instance.
 * Provides the staff service as a decorator for other plugins to use.
 */
import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';

import { registerAppraisalRoutes } from './appraisal-routes.js';
import { AppraisalService, type WorkflowIntegration } from './appraisal-service.js';
import type { StaffAssignmentRepository } from './assignment-repository.js';
import { registerAssignmentRoutes } from './assignment-routes.js';
import { StaffAssignmentService } from './assignment-service.js';
import {
  createAppraisalRepositories,
  createStatutoryStore,
  createTrainingRepositories,
  type AppraisalRepositories,
  type TrainingRepositories,
} from './create-hr-repositories.js';
import { createStaffHrStore } from './create-staff-hr-store.js';
import { registerStaffHrRoutes } from './hr-routes.js';
import { StaffHrService } from './hr-service.js';
import type { StaffHrStore } from './hr-store.js';
import type { StaffLeaveRepository } from './leave-repository.js';
import { registerStaffLeaveRoutes } from './leave-routes.js';
import { StaffLeaveService } from './leave-service.js';
import {
  resolvePayrollLopDivisor,
  resolvePayrollProrationPolicy,
  type PayrollProrationPolicy,
} from './payroll-compute.js';
import { createStaffLeaveRepository } from './pg-leave-repository.js';
import { registerStaffRoutes } from './routes.js';
import type { StaffAuditSink } from './staff-audit.js';
import type { StaffRepository } from './staff-repository.js';
import { StaffService } from './staff-service.js';
import { staffIdsOnLeave } from './staff-type.js';
import { PayrollReturnsService } from './statutory/returns/returns-service.js';
import { StaffStatutoryService } from './statutory/statutory-service.js';
import type { StatutoryStore } from './statutory/statutory-store.js';
import { registerTrainingRoutes } from './training-routes.js';
import { TrainingService, type NotificationIntegration } from './training-service.js';

/**
 * Options for the staff plugin.
 */
export interface StaffPluginOptions {
  /** Staff repository implementation */
  repository: StaffRepository;
  /** Staff assignment repository implementation (optional — if not provided, assignment routes are not registered) */
  assignmentRepository?: StaffAssignmentRepository;
  /** Staff leave repository (optional — defaults to PG when DATABASE_URL else in-memory) */
  leaveRepository?: StaffLeaveRepository;
  /** G-918 HR ops store (contracts / qualifications / attendance) */
  hrStore?: StaffHrStore;
  /** PR-B6 statutory store (optional — defaults to PG when DATABASE_URL else in-memory) */
  statutoryStore?: StatutoryStore;
  /** Appraisal stores (optional — defaults to PG when DATABASE_URL else in-memory) */
  appraisalRepositories?: AppraisalRepositories;
  /** Training stores (optional — defaults to PG when DATABASE_URL else in-memory) */
  trainingRepositories?: TrainingRepositories;
  /** Optional workflow integration for appraisal approval chains */
  appraisalWorkflowIntegration?: WorkflowIntegration;
  /** Optional notification integration for certification expiry alerts */
  trainingNotificationIntegration?: NotificationIntegration;
  /**
   * PRC-H089: mid-month offboard pay policy. Defaults to `process.env.PAYROLL_PRORATION`
   * ('calendar_days' when unset). An unknown value fails plugin registration.
   */
  payrollProration?: PayrollProrationPolicy;
  /**
   * PRC-M544: domain audit sink for payroll runs, contracts, salary changes, leave decisions,
   * offboarding and qualification verification. Omitted: no audit events.
   */
  auditSink?: StaffAuditSink | null;
  /** Route prefix for staff (default: '/staff') */
  prefix?: string;
}

// Extend Fastify types
declare module 'fastify' {
  interface FastifyInstance {
    staffService: StaffService;
    staffAssignmentService?: StaffAssignmentService;
    staffLeaveService?: StaffLeaveService;
    staffHrService?: StaffHrService;
    staffAppraisalService?: AppraisalService;
    staffTrainingService?: TrainingService;
  }
}

/**
 * Fastify plugin that registers the staff service and routes.
 */
export const staffPlugin = fp(
  async function staffPluginImpl(fastify: FastifyInstance, options: StaffPluginOptions) {
    const { repository, assignmentRepository, prefix = '/staff' } = options;
    const leaveRepository = options.leaveRepository ?? createStaffLeaveRepository();

    // Create staff service instance
    const auditSink = options.auditSink ?? null;
    const staffService = new StaffService(repository, { auditSink });

    // Decorate fastify with the staff service
    fastify.decorate('staffService', staffService);
    // PRC-M374: every HR sub-record must reference a staff row in the caller's tenant.
    const staffExists = async (tenantId: string, staffId: string) =>
      (await repository.findById(staffId, tenantId)) !== null;

    // Encapsulate each route module that installs plugin-wide preHandlers so
    // `fp` does not leak staff RBAC onto other gateway domains (W1-SEC-02).
    await fastify.register(async (scope) => {
      await registerStaffRoutes(scope, {
        staffService,
        prefix,
        // PRC-M120: "On leave" tab = approved leave covering today.
        onLeaveStaffIds: async (tenantId, today) =>
          staffIdsOnLeave(await leaveRepository.listLeaves(tenantId), today),
      });
    });

    // Register assignment routes if repository is provided
    if (assignmentRepository) {
      const assignmentService = new StaffAssignmentService(assignmentRepository, staffExists);
      fastify.decorate('staffAssignmentService', assignmentService);

      await fastify.register(async (scope) => {
        await registerAssignmentRoutes(scope, {
          assignmentService,
          prefix: `${prefix}/assignments`,
        });
      });
    }

    const leaveService = new StaffLeaveService(leaveRepository, staffExists, { auditSink });
    fastify.decorate('staffLeaveService', leaveService);
    await fastify.register(async (scope) => {
      await registerStaffLeaveRoutes(scope, {
        leaveService,
        staffService,
        prefix,
        staffExists,
      });
    });

    const hrStore = options.hrStore ?? createStaffHrStore();
    const statutoryStore = options.statutoryStore ?? createStatutoryStore();
    const statutoryService = new StaffStatutoryService(statutoryStore, staffService, auditSink);
    const hrService = new StaffHrService(hrStore, staffService, {
      payrollProration:
        options.payrollProration ?? resolvePayrollProrationPolicy(process.env.PAYROLL_PRORATION),
      // PRC-M370: LOP divisor (DR37) and approved unpaid leave as a pay deduction.
      lopDivisor: resolvePayrollLopDivisor(process.env.PAYROLL_LOP_DIVISOR),
      unpaidLeaveSource: leaveRepository,
      auditSink,
      // PR-B6: EPF/ESI/PT/TDS for staff with a statutory profile (needs CA verification).
      statutoryStore,
    });
    fastify.decorate('staffHrService', hrService);
    // PR-B7: payroll returns read posted runs, profiles and settings (needs CA verification).
    const returnsService = new PayrollReturnsService(
      hrStore,
      statutoryStore,
      staffService,
      auditSink,
    );
    await fastify.register(async (scope) => {
      await registerStaffHrRoutes(scope, {
        hrService,
        staffService,
        statutoryService,
        returnsService,
        prefix,
      });
    });

    // G-717: appraisals + training were implemented but never mounted.
    const appraisalRepos = options.appraisalRepositories ?? createAppraisalRepositories();
    const appraisalService = new AppraisalService(
      appraisalRepos.templateRepository,
      appraisalRepos.appraisalRepository,
      options.appraisalWorkflowIntegration,
      staffExists,
    );
    fastify.decorate('staffAppraisalService', appraisalService);
    await fastify.register(async (scope) => {
      await registerAppraisalRoutes(scope, {
        appraisalService,
        prefix: `${prefix}/appraisals`,
      });
    });

    const trainingRepos = options.trainingRepositories ?? createTrainingRepositories();
    const trainingService = new TrainingService(
      trainingRepos.programRepository,
      trainingRepos.sessionRepository,
      trainingRepos.attendanceRepository,
      trainingRepos.certificationRepository,
      options.trainingNotificationIntegration,
      staffExists,
    );
    fastify.decorate('staffTrainingService', trainingService);
    await fastify.register(async (scope) => {
      await registerTrainingRoutes(scope, {
        trainingService,
        prefix: `${prefix}/training`,
      });
    });
  },
  {
    name: '@proctira/backend-staff',
    fastify: '5.x',
    dependencies: [],
  },
);
