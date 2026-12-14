/**
 * Transport Repository Interface
 *
 * Defines the data access contract for transport operations.
 * Implementations can use Prisma, in-memory stores, or other backends.
 *
 * Requirements: 1.2 (Transport_Module)
 */
import type { PaginationOptions, PaginatedResult } from '@proctira/common';

// ─── Transport Route Entity ──────────────────────────────────────────────────

export type RouteStatus = 'active' | 'inactive' | 'suspended';

export interface TransportRouteEntity {
  id: string;
  tenantId: string;
  name: string;
  description: string | null;
  status: RouteStatus;
  startLocation: string;
  endLocation: string;
  distanceKm: number | null;
  estimatedDurationMinutes: number | null;
  operatingDays: string[];
  departureTime: string | null;
  returnTime: string | null;
  institutionId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RouteFilter {
  status?: RouteStatus;
  institutionId?: string;
  search?: string;
}

// ─── Route Stop Entity ───────────────────────────────────────────────────────

export interface RouteStopEntity {
  id: string;
  tenantId: string;
  routeId: string;
  name: string;
  latitude: number | null;
  longitude: number | null;
  stopOrder: number;
  pickupTime: string | null;
  dropoffTime: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// ─── Vehicle Entity ──────────────────────────────────────────────────────────

export type VehicleStatus = 'active' | 'inactive' | 'maintenance' | 'retired';

export interface VehicleEntity {
  id: string;
  tenantId: string;
  registrationNumber: string;
  make: string | null;
  model: string | null;
  year: number | null;
  capacity: number;
  status: VehicleStatus;
  insuranceExpiry: string | null;
  lastServiceDate: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VehicleFilter {
  status?: VehicleStatus;
  search?: string;
}

// ─── Driver Assignment Entity ────────────────────────────────────────────────

export interface DriverAssignmentEntity {
  id: string;
  tenantId: string;
  vehicleId: string;
  driverId: string;
  routeId: string | null;
  startDate: string;
  endDate: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface DriverAssignmentFilter {
  vehicleId?: string;
  driverId?: string;
  routeId?: string;
  isActive?: boolean;
  /** T-D4: YYYY-MM-DD; only assignments with start_date <= day and no end_date or end_date >= day. */
  activeOn?: string;
}

// ─── Student Assignment Entity ───────────────────────────────────────────────

export interface StudentRouteAssignmentEntity {
  id: string;
  tenantId: string;
  studentId: string;
  routeId: string;
  stopId: string | null;
  startDate: string;
  endDate: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface StudentAssignmentFilter {
  studentId?: string;
  routeId?: string;
  stopId?: string;
  isActive?: boolean;
  /** T-D4: YYYY-MM-DD; only assignments with start_date <= day and no end_date or end_date >= day. */
  activeOn?: string;
}

// ─── Wave 9 / G-920 ops entities ──────────────────────────────────────────────

export interface VehicleDeviceEntity {
  id: string;
  tenantId: string;
  vehicleId: string;
  deviceId: string;
  deviceKeyHash: string;
  isActive: boolean;
  /** PRC-M443: last key rotation (db/sql/376). */
  keyRotatedAt?: Date | null;
  /** PRC-M443: set when the device is deactivated; the row is kept for audit. */
  deactivatedAt?: Date | null;
  deactivatedBy?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface GpsPingEntity {
  id: string;
  tenantId: string;
  vehicleId: string;
  deviceId: string;
  pingId: string;
  latitude: number;
  longitude: number;
  recordedAt: Date;
  speedKph: number | null;
  headingDeg: number | null;
  createdAt: Date;
}

export type TripDirection = 'pickup' | 'drop';
export type BusAttendanceStatus = 'boarded' | 'alighted' | 'absent';

export interface BusAttendanceEntity {
  id: string;
  tenantId: string;
  routeId: string;
  tripDate: string;
  direction: TripDirection;
  studentId: string;
  stopId: string | null;
  status: BusAttendanceStatus;
  recordedAt: Date;
  recordedBy: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export type AlertKind = 'delay_minutes' | 'geofence_exit' | 'missed_pickup';

export interface AlertRuleEntity {
  id: string;
  tenantId: string;
  kind: AlertKind;
  threshold: number;
  channels: string[];
  routeId: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface TransportAlertEntity {
  id: string;
  tenantId: string;
  ruleId: string;
  kind: AlertKind;
  vehicleId: string | null;
  routeId: string | null;
  studentId: string | null;
  message: string;
  payload: Record<string, unknown>;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
  createdAt: Date;
}

export interface TransportFeeStructureEntity {
  id: string;
  tenantId: string;
  name: string;
  routeId: string | null;
  stopId: string | null;
  minDistanceKm: number | null;
  maxDistanceKm: number | null;
  amountCents: number;
  currency: string;
  feesStructureId: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export type TransportFeeLinkStatus = 'invoiced' | 'pending' | 'skipped';

/** PRC-M439: prefix of the retry lease marker stored in transport_fee_links.reason. */
export const FEE_LINK_LEASE_PREFIX = 'retry-lease:';

export interface TransportFeeLinkEntity {
  id: string;
  tenantId: string;
  assignmentId: string;
  studentId: string;
  transportFeeStructureId: string | null;
  feesInvoiceId: string | null;
  feesStructureId: string | null;
  status: TransportFeeLinkStatus;
  reason: string | null;
  createdAt: Date;
}

// ─── Repository Interface ────────────────────────────────────────────────────

export interface TransportRepository {
  // Route operations
  createRoute(
    data: Omit<TransportRouteEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<TransportRouteEntity>;
  updateRoute(
    id: string,
    tenantId: string,
    data: Partial<TransportRouteEntity>,
  ): Promise<TransportRouteEntity | null>;
  findRouteById(id: string, tenantId: string): Promise<TransportRouteEntity | null>;
  listRoutes(
    tenantId: string,
    filter: RouteFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<TransportRouteEntity>>;
  deleteRoute(id: string, tenantId: string): Promise<boolean>;

  // Route stop operations
  createStop(data: Omit<RouteStopEntity, 'createdAt' | 'updatedAt'>): Promise<RouteStopEntity>;
  updateStop(
    id: string,
    tenantId: string,
    data: Partial<RouteStopEntity>,
  ): Promise<RouteStopEntity | null>;
  findStopById(id: string, tenantId: string): Promise<RouteStopEntity | null>;
  listStopsByRoute(routeId: string, tenantId: string): Promise<RouteStopEntity[]>;
  deleteStop(id: string, tenantId: string): Promise<boolean>;

  // Vehicle operations
  createVehicle(data: Omit<VehicleEntity, 'createdAt' | 'updatedAt'>): Promise<VehicleEntity>;
  updateVehicle(
    id: string,
    tenantId: string,
    data: Partial<VehicleEntity>,
  ): Promise<VehicleEntity | null>;
  findVehicleById(id: string, tenantId: string): Promise<VehicleEntity | null>;
  findVehicleByRegistration(
    registrationNumber: string,
    tenantId: string,
  ): Promise<VehicleEntity | null>;
  listVehicles(
    tenantId: string,
    filter: VehicleFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<VehicleEntity>>;
  deleteVehicle(id: string, tenantId: string): Promise<boolean>;

  // Driver assignment operations
  createDriverAssignment(
    data: Omit<DriverAssignmentEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<DriverAssignmentEntity>;
  updateDriverAssignment(
    id: string,
    tenantId: string,
    data: Partial<DriverAssignmentEntity>,
  ): Promise<DriverAssignmentEntity | null>;
  findDriverAssignmentById(id: string, tenantId: string): Promise<DriverAssignmentEntity | null>;
  listDriverAssignments(
    tenantId: string,
    filter: DriverAssignmentFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<DriverAssignmentEntity>>;
  findActiveDriverAssignment(
    vehicleId: string,
    tenantId: string,
  ): Promise<DriverAssignmentEntity | null>;

  // Student route assignment operations
  createStudentAssignment(
    data: Omit<StudentRouteAssignmentEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<StudentRouteAssignmentEntity>;
  updateStudentAssignment(
    id: string,
    tenantId: string,
    data: Partial<StudentRouteAssignmentEntity>,
  ): Promise<StudentRouteAssignmentEntity | null>;
  findStudentAssignmentById(
    id: string,
    tenantId: string,
  ): Promise<StudentRouteAssignmentEntity | null>;
  listStudentAssignments(
    tenantId: string,
    filter: StudentAssignmentFilter,
    pagination: PaginationOptions,
  ): Promise<PaginatedResult<StudentRouteAssignmentEntity>>;
  findActiveStudentAssignment(
    studentId: string,
    tenantId: string,
  ): Promise<StudentRouteAssignmentEntity | null>;

  // Wave 9 / G-920 ops
  listAllStops(tenantId: string): Promise<RouteStopEntity[]>;

  registerVehicleDevice(
    data: Omit<VehicleDeviceEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<VehicleDeviceEntity>;
  /** Active devices only, unless `includeInactive` (device ids are never reused). */
  findDeviceByDeviceId(
    deviceId: string,
    tenantId: string,
    options?: { includeInactive?: boolean },
  ): Promise<VehicleDeviceEntity | null>;
  findDeviceByVehicleId(vehicleId: string, tenantId: string): Promise<VehicleDeviceEntity | null>;
  /** PRC-M443: replace the key hash of an active device; null when it is not active. */
  rotateVehicleDeviceKey(
    tenantId: string,
    id: string,
    deviceKeyHash: string,
  ): Promise<VehicleDeviceEntity | null>;
  /** PRC-M443: deactivate an active device (kept for audit); null when it is not active. */
  deactivateVehicleDevice(
    tenantId: string,
    id: string,
    actorId: string,
  ): Promise<VehicleDeviceEntity | null>;

  ingestGpsPing(
    data: Omit<GpsPingEntity, 'createdAt'>,
  ): Promise<{ ping: GpsPingEntity; duplicate: boolean }>;
  /** PRC-M446: idempotent batch insert in one transaction (all rows share one tenant). */
  ingestGpsPings(
    tenantId: string,
    rows: Array<Omit<GpsPingEntity, 'createdAt'>>,
  ): Promise<Array<{ ping: GpsPingEntity; duplicate: boolean }>>;
  /** PRC-M451: newest first, only pings recorded at/after `since`, at most `limit` rows. */
  listGpsPingsForVehicle(
    tenantId: string,
    vehicleId: string,
    window: { since: Date; limit: number },
  ): Promise<GpsPingEntity[]>;
  /** PRC-M451: latest ping per vehicle among pings recorded at/after `since`. */
  listLatestGpsPingPerVehicle(tenantId: string, since: Date): Promise<GpsPingEntity[]>;
  /**
   * PRC-M451 (DR35): erase pings recorded before `cutoff`; returns the number
   * erased. Erases nothing while the tenant is on legal hold.
   */
  purgeGpsPingsRecordedBefore(tenantId: string, cutoff: Date): Promise<number>;
  /** PRC-M451: tenants the GPS retention sweep visits. */
  listTenantIdsForGpsRetention(): Promise<string[]>;

  upsertBusAttendance(
    data: Omit<BusAttendanceEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<BusAttendanceEntity>;
  listBusAttendanceTrip(
    tenantId: string,
    filter: { routeId: string; tripDate: string; direction: TripDirection },
  ): Promise<BusAttendanceEntity[]>;

  createAlertRule(data: Omit<AlertRuleEntity, 'createdAt' | 'updatedAt'>): Promise<AlertRuleEntity>;
  listAlertRules(tenantId: string): Promise<AlertRuleEntity[]>;
  createAlert(data: Omit<TransportAlertEntity, 'createdAt'>): Promise<TransportAlertEntity>;
  listAlerts(tenantId: string): Promise<TransportAlertEntity[]>;
  acknowledgeAlert(
    id: string,
    tenantId: string,
    acknowledgedBy: string,
  ): Promise<TransportAlertEntity | null>;

  createTransportFeeStructure(
    data: Omit<TransportFeeStructureEntity, 'createdAt' | 'updatedAt'>,
  ): Promise<TransportFeeStructureEntity>;
  listTransportFeeStructures(tenantId: string): Promise<TransportFeeStructureEntity[]>;
  createFeeLink(data: Omit<TransportFeeLinkEntity, 'createdAt'>): Promise<TransportFeeLinkEntity>;
  listFeeLinks(tenantId: string): Promise<TransportFeeLinkEntity[]>;
  findFeeLinkByAssignment(
    assignmentId: string,
    tenantId: string,
  ): Promise<TransportFeeLinkEntity | null>;
  /** PRC-M439: attach the Fees structure id after the local band row exists. */
  setTransportFeeStructureFeesId(
    id: string,
    tenantId: string,
    feesStructureId: string,
  ): Promise<TransportFeeStructureEntity | null>;
  /**
   * PRC-M439: atomically lease up to `limit` pending fee links (status='pending' and no live
   * lease). The lease is stored in `reason` as `retry-lease:<token>:<expiresEpochMs>`.
   */
  claimPendingFeeLinks(
    tenantId: string,
    leaseToken: string,
    leaseExpiresAt: Date,
    limit: number,
  ): Promise<TransportFeeLinkEntity[]>;
  /**
   * PRC-M439: settle a pending link. When `leaseToken` is given the update applies only while
   * that lease is still held (exactly-once invoicing); returns null when the guard fails.
   */
  settleFeeLink(
    id: string,
    tenantId: string,
    patch: { status: TransportFeeLinkStatus; feesInvoiceId: string | null; reason: string | null },
    leaseToken?: string,
  ): Promise<TransportFeeLinkEntity | null>;
  countPendingFeeLinks(tenantId: string): Promise<number>;
}
