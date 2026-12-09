/**
 * Hostel repository interface (in-memory v1).
 */
import type { PaginatedResult, PaginationOptions } from '@proctira/common';

export type HostelStatus = 'active' | 'inactive' | 'maintenance';
export type LeaveStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';
export type VisitorStatus = 'expected' | 'checked_in' | 'checked_out' | 'denied';

/** Thrown when an active bed claim violates unique-active-bed / student invariants. */
export class BedAssignmentConflictError extends Error {
  /** PRC-M277: ROOM_FULL when the room already holds `capacity` active assignments. */
  readonly code: 'BED_UNAVAILABLE' | 'STUDENT_ALREADY_ASSIGNED' | 'ROOM_FULL';

  constructor(code: BedAssignmentConflictError['code'], message: string) {
    super(message);
    this.name = 'BedAssignmentConflictError';
    this.code = code;
  }
}

export interface HostelEntity {
  id: string;
  tenantId: string;
  name: string;
  code: string;
  address: string | null;
  capacity: number;
  status: HostelStatus;
  /** PRC-L118 (DR49): owning institution; null = legacy hostel not yet linked. */
  institutionId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

/** PRC-L118: hostel list filter; `institutionId` matches only hostels linked to it. */
export interface HostelListFilter {
  institutionId?: string;
}

export interface HostelAssignmentEntity {
  id: string;
  tenantId: string;
  studentId: string;
  bedId: string;
  startDate: string;
  endDate: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostelLeaveEntity {
  id: string;
  tenantId: string;
  studentId: string;
  hostelId: string;
  startDate: string;
  endDate: string;
  reason: string | null;
  status: LeaveStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostelVisitorEntity {
  id: string;
  tenantId: string;
  hostelId: string;
  visitorName: string;
  studentId: string;
  visitDate: string;
  status: VisitorStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostelBlockEntity {
  id: string;
  tenantId: string;
  hostelId: string;
  name: string;
  floor: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostelRoomEntity {
  id: string;
  tenantId: string;
  blockId: string;
  roomNumber: string;
  capacity: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostelBedEntity {
  id: string;
  tenantId: string;
  roomId: string;
  bedLabel: string;
  isAvailable: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type MessMeal = 'breakfast' | 'lunch' | 'dinner' | 'snacks';
export type MessPlanStatus = 'active' | 'inactive';
export type MessSubscriptionStatus = 'active' | 'paused' | 'cancelled';
export type GatePassStatus = 'pending' | 'approved' | 'rejected' | 'out' | 'in';
export type GatePassRequestedBy = 'resident' | 'parent';
export type HostelAttendanceStatus = 'present' | 'absent' | 'leave';

export interface MessPlanEntity {
  id: string;
  tenantId: string;
  hostelId: string;
  name: string;
  mealCount: number;
  status: MessPlanStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessMenuItemEntity {
  id: string;
  tenantId: string;
  planId: string;
  weekday: number;
  meal: MessMeal;
  itemName: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface MessSubscriptionEntity {
  id: string;
  tenantId: string;
  planId: string;
  studentId: string;
  startDate: string;
  endDate: string | null;
  status: MessSubscriptionStatus;
  createdAt: Date;
  updatedAt: Date;
}

export interface GatePassEntity {
  id: string;
  tenantId: string;
  hostelId: string;
  studentId: string;
  requestedBy: GatePassRequestedBy;
  requesterUserId: string | null;
  reason: string | null;
  expectedOutAt: Date;
  expectedInAt: Date;
  status: GatePassStatus;
  decidedBy: string | null;
  outAt: Date | null;
  inAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostelFeeStructureEntity {
  id: string;
  tenantId: string;
  hostelId: string;
  roomType: string;
  termLabel: string;
  amountCents: number;
  currency: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface HostelAttendanceEntity {
  id: string;
  tenantId: string;
  blockId: string;
  studentId: string;
  onDate: string;
  status: HostelAttendanceStatus;
  reason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type NewMessPlan = Omit<MessPlanEntity, 'createdAt' | 'updatedAt'>;
export type NewMessMenuItem = Omit<MessMenuItemEntity, 'createdAt' | 'updatedAt'>;
export type NewMessSubscription = Omit<MessSubscriptionEntity, 'createdAt' | 'updatedAt'>;
export type NewGatePass = Omit<GatePassEntity, 'createdAt' | 'updatedAt'>;
export type NewHostelFeeStructure = Omit<HostelFeeStructureEntity, 'createdAt' | 'updatedAt'>;
export type NewHostelAttendance = Omit<HostelAttendanceEntity, 'createdAt' | 'updatedAt'>;

export interface HostelRepository {
  createHostel(data: Omit<HostelEntity, 'createdAt' | 'updatedAt'>): Promise<HostelEntity>;
  listHostels(tenantId: string, filter?: HostelListFilter): Promise<HostelEntity[]>;
  findHostelById(id: string, tenantId: string): Promise<HostelEntity | null>;

  createAssignment(
    data: Omit<HostelAssignmentEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<HostelAssignmentEntity>;
  /**
   * Atomically claim a bed for an active assignment.
   * Serializes concurrent claims (Pg: `SELECT … FOR UPDATE` on the bed row) and
   * enforces one active assignment per bed and per student.
   * @throws {BedAssignmentConflictError}
   */
  createActiveAssignment(
    data: Omit<HostelAssignmentEntity, 'createdAt' | 'updatedAt'> & { isActive: true },
  ): Promise<HostelAssignmentEntity>;
  /** PRC-M277: tenant-bound lookup; null for a missing or other-tenant assignment. */
  findAssignmentById(id: string, tenantId: string): Promise<HostelAssignmentEntity | null>;
  /**
   * PRC-M277: end an active assignment (is_active = false, end_date) and free its bed in
   * one unit. Returns null when the assignment is missing or no longer active.
   */
  releaseAssignment(
    id: string,
    tenantId: string,
    endDate: string,
  ): Promise<HostelAssignmentEntity | null>;
  /** PRC-M278: one bounded page of the tenant's rows plus paging meta. */
  listAssignments(
    tenantId: string,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<HostelAssignmentEntity>>;

  createLeave(data: Omit<HostelLeaveEntity, 'createdAt' | 'updatedAt'>): Promise<HostelLeaveEntity>;
  /** PRC-M278: one bounded page of the tenant's rows plus paging meta. */
  listLeaves(
    tenantId: string,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<HostelLeaveEntity>>;
  findLeaveById(id: string, tenantId: string): Promise<HostelLeaveEntity | null>;
  updateLeave(
    id: string,
    tenantId: string,
    data: Partial<Pick<HostelLeaveEntity, 'status'>>,
    /** PRC-L116: only update when the current status still equals this (else null). */
    expectedStatus?: LeaveStatus,
  ): Promise<HostelLeaveEntity | null>;

  createVisitor(
    data: Omit<HostelVisitorEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<HostelVisitorEntity>;
  /** PRC-M278: one bounded page of the tenant's rows plus paging meta. */
  listVisitors(
    tenantId: string,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<HostelVisitorEntity>>;
  findVisitorById(id: string, tenantId: string): Promise<HostelVisitorEntity | null>;
  updateVisitor(
    id: string,
    tenantId: string,
    data: Partial<Pick<HostelVisitorEntity, 'status'>>,
    /** PRC-L116: only update when the current status still equals this (else null). */
    expectedStatus?: VisitorStatus,
  ): Promise<HostelVisitorEntity | null>;

  createBlock(data: Omit<HostelBlockEntity, 'createdAt' | 'updatedAt'>): Promise<HostelBlockEntity>;
  listBlocks(tenantId: string, hostelId?: string): Promise<HostelBlockEntity[]>;
  /** H-D3: tenant-bound lookup; null for a missing or other-tenant block. */
  findBlockById(id: string, tenantId: string): Promise<HostelBlockEntity | null>;

  createRoom(data: Omit<HostelRoomEntity, 'createdAt' | 'updatedAt'>): Promise<HostelRoomEntity>;
  listRooms(tenantId: string, blockId?: string): Promise<HostelRoomEntity[]>;
  /** H-D3: tenant-bound lookup; null for a missing or other-tenant room. */
  findRoomById(id: string, tenantId: string): Promise<HostelRoomEntity | null>;

  createBed(data: Omit<HostelBedEntity, 'createdAt' | 'updatedAt'>): Promise<HostelBedEntity>;
  listBeds(tenantId: string, roomId?: string): Promise<HostelBedEntity[]>;
  findBedById(id: string, tenantId: string): Promise<HostelBedEntity | null>;
  updateBed(
    id: string,
    tenantId: string,
    data: Partial<Pick<HostelBedEntity, 'isAvailable'>>,
  ): Promise<HostelBedEntity | null>;

  createMessPlan(data: NewMessPlan): Promise<MessPlanEntity>;
  listMessPlans(tenantId: string, hostelId?: string): Promise<MessPlanEntity[]>;
  findMessPlanById(id: string, tenantId: string): Promise<MessPlanEntity | null>;
  createMessMenuItem(data: NewMessMenuItem): Promise<MessMenuItemEntity>;
  listMessMenuItems(tenantId: string, planId: string): Promise<MessMenuItemEntity[]>;
  createMessSubscription(data: NewMessSubscription): Promise<MessSubscriptionEntity>;
  listMessSubscriptions(tenantId: string, planId?: string): Promise<MessSubscriptionEntity[]>;

  createGatePass(data: NewGatePass): Promise<GatePassEntity>;
  listGatePasses(tenantId: string, hostelId?: string): Promise<GatePassEntity[]>;
  findGatePassById(id: string, tenantId: string): Promise<GatePassEntity | null>;
  updateGatePass(
    id: string,
    tenantId: string,
    data: Partial<Pick<GatePassEntity, 'status' | 'decidedBy' | 'outAt' | 'inAt'>>,
    /** PRC-L116: only update when the current status still equals this (else null). */
    expectedStatus?: GatePassStatus,
  ): Promise<GatePassEntity | null>;

  createFeeStructure(data: NewHostelFeeStructure): Promise<HostelFeeStructureEntity>;
  listFeeStructures(tenantId: string, hostelId?: string): Promise<HostelFeeStructureEntity[]>;

  upsertAttendance(data: NewHostelAttendance): Promise<HostelAttendanceEntity>;
  listAttendance(
    tenantId: string,
    blockId: string,
    onDate: string,
  ): Promise<HostelAttendanceEntity[]>;
}
