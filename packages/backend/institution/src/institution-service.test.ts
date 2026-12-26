/**
 * Unit tests for InstitutionService.
 *
 * Tests cover:
 * - Create institution with required field validation
 * - Unique code enforcement across all institutions
 * - Unique name within area enforcement
 * - Update institution with uniqueness checks
 * - Deactivation logic (set status inactive)
 * - Get by ID
 * - List with pagination and filtering
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { ConflictError, NotFoundError, BusinessRuleError } from '@proctira/common';

import { InMemoryInstitutionRepository } from './in-memory-repository.js';
import { InstitutionService } from './institution-service.js';
import type { CreateInstitutionInput, UpdateInstitutionInput } from './schemas.js';

// Helper to generate valid UUIDs for testing
function uuid(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

const TENANT_ID = uuid();

function validCreateInput(overrides: Partial<CreateInstitutionInput> = {}): CreateInstitutionInput {
  return {
    name: 'Test School',
    code: `SCH-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    areaId: uuid(),
    typeId: uuid(),
    sectorId: uuid(),
    ownershipId: uuid(),
    ...overrides,
  };
}

describe('InstitutionService', () => {
  let repository: InMemoryInstitutionRepository;
  let service: InstitutionService;

  beforeEach(() => {
    repository = new InMemoryInstitutionRepository();
    service = new InstitutionService(repository);
  });

  describe('create', () => {
    it('should create an institution with all required fields', async () => {
      const input = validCreateInput();
      const result = await service.create(TENANT_ID, input);

      expect(result).toBeDefined();
      expect(result.id).toBeDefined();
      expect(result.name).toBe(input.name);
      expect(result.code).toBe(input.code);
      expect(result.areaId).toBe(input.areaId);
      expect(result.typeId).toBe(input.typeId);
      expect(result.sectorId).toBe(input.sectorId);
      expect(result.ownershipId).toBe(input.ownershipId);
      expect(result.status).toBe('ACTIVE');
      expect(result.tenantId).toBe(TENANT_ID);
      expect(result.createdAt).toBeInstanceOf(Date);
      expect(result.updatedAt).toBeInstanceOf(Date);
    });

    it('should create an institution with optional fields', async () => {
      const input = validCreateInput({
        latitude: 40.7128,
        longitude: -74.006,
        address: '123 Main St',
        contactPhone: '+1234567890',
        contactEmail: 'school@example.com',
      });

      const result = await service.create(TENANT_ID, input);

      expect(result.latitude).toBe(40.7128);
      expect(result.longitude).toBe(-74.006);
      expect(result.address).toBe('123 Main St');
      expect(result.contactPhone).toBe('+1234567890');
      expect(result.contactEmail).toBe('school@example.com');
    });

    it('should set optional fields to null when not provided', async () => {
      const input = validCreateInput();
      const result = await service.create(TENANT_ID, input);

      expect(result.latitude).toBeNull();
      expect(result.longitude).toBeNull();
      expect(result.address).toBeNull();
      expect(result.contactPhone).toBeNull();
      expect(result.contactEmail).toBeNull();
      expect(result.deactivationReason).toBeNull();
    });

    it('should throw ConflictError when institution code already exists', async () => {
      const code = 'UNIQUE-CODE-001';
      const input1 = validCreateInput({ code });
      await service.create(TENANT_ID, input1);

      const input2 = validCreateInput({ code });
      await expect(service.create(TENANT_ID, input2)).rejects.toThrow(ConflictError);
      await expect(service.create(TENANT_ID, input2)).rejects.toThrow(
        `Institution with code '${code}' already exists`,
      );
    });

    // PRC-M287: code uniqueness is per-tenant, matching the DB's
    // `@@unique([tenantId, code])` — a different tenant reusing the same
    // code is not a conflict (see the PRC-M287 case below for the positive
    // assertion of this behavior).

    it('should throw ConflictError when name already exists in the same area', async () => {
      const areaId = uuid();
      const name = 'Springfield Elementary';
      const input1 = validCreateInput({ name, areaId });
      await service.create(TENANT_ID, input1);

      const input2 = validCreateInput({ name, areaId });
      await expect(service.create(TENANT_ID, input2)).rejects.toThrow(ConflictError);
      await expect(service.create(TENANT_ID, input2)).rejects.toThrow(
        `Institution with name '${name}' already exists in the specified area`,
      );
    });

    it('should allow same name in different areas', async () => {
      const name = 'Central School';
      const areaId1 = uuid();
      const areaId2 = uuid();

      const input1 = validCreateInput({ name, areaId: areaId1 });
      const input2 = validCreateInput({ name, areaId: areaId2 });

      const result1 = await service.create(TENANT_ID, input1);
      const result2 = await service.create(TENANT_ID, input2);

      expect(result1.name).toBe(name);
      expect(result2.name).toBe(name);
      expect(result1.areaId).toBe(areaId1);
      expect(result2.areaId).toBe(areaId2);
    });

    // PRC-M287: the DB enforces per-tenant uniqueness; the in-memory test
    // double previously enforced a stricter global uniqueness that
    // production never had.
    it('should allow the same code in different tenants (PRC-M287)', async () => {
      const code = 'PER-TENANT-CODE';
      const tenantA = uuid();
      const tenantB = uuid();
      const inputA = validCreateInput({ code });
      const inputB = validCreateInput({ code });

      const resultA = await service.create(tenantA, inputA);
      const resultB = await service.create(tenantB, inputB);

      expect(resultA.code).toBe(code);
      expect(resultB.code).toBe(code);
    });

    it('should allow same name in different tenants within the same area', async () => {
      const name = 'National School';
      const areaId = uuid();

      const input1 = validCreateInput({ name, areaId });
      const input2 = validCreateInput({ name, areaId });

      const tenant1 = uuid();
      const tenant2 = uuid();

      const result1 = await service.create(tenant1, input1);
      const result2 = await service.create(tenant2, input2);

      expect(result1.name).toBe(name);
      expect(result2.name).toBe(name);
    });
  });

  describe('update', () => {
    it('should update an institution with partial data', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      const updateInput: UpdateInstitutionInput = {
        name: 'Updated School Name',
        address: '456 New Address',
      };

      const updated = await service.update(TENANT_ID, created.id, updateInput);

      expect(updated.name).toBe('Updated School Name');
      expect(updated.address).toBe('456 New Address');
      // Unchanged fields should remain
      expect(updated.code).toBe(input.code);
      expect(updated.areaId).toBe(input.areaId);
    });

    it('should throw NotFoundError when institution does not exist', async () => {
      const fakeId = uuid();
      const updateInput: UpdateInstitutionInput = { name: 'New Name' };

      await expect(service.update(TENANT_ID, fakeId, updateInput)).rejects.toThrow(NotFoundError);
    });

    it('should throw NotFoundError when institution belongs to different tenant', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      const otherTenantId = uuid();
      const updateInput: UpdateInstitutionInput = { name: 'New Name' };

      await expect(service.update(otherTenantId, created.id, updateInput)).rejects.toThrow(
        NotFoundError,
      );
    });

    it('should throw ConflictError when updating code to an existing code', async () => {
      const input1 = validCreateInput({ code: 'CODE-A' });
      const input2 = validCreateInput({ code: 'CODE-B' });
      await service.create(TENANT_ID, input1);
      const created2 = await service.create(TENANT_ID, input2);

      const updateInput: UpdateInstitutionInput = { code: 'CODE-A' };
      await expect(service.update(TENANT_ID, created2.id, updateInput)).rejects.toThrow(
        ConflictError,
      );
    });

    it('should allow updating code to the same code (no change)', async () => {
      const input = validCreateInput({ code: 'SAME-CODE' });
      const created = await service.create(TENANT_ID, input);

      const updateInput: UpdateInstitutionInput = { code: 'SAME-CODE' };
      const updated = await service.update(TENANT_ID, created.id, updateInput);

      expect(updated.code).toBe('SAME-CODE');
    });

    it('should throw ConflictError when updating name to existing name in same area', async () => {
      const areaId = uuid();
      const input1 = validCreateInput({ name: 'School A', areaId });
      const input2 = validCreateInput({ name: 'School B', areaId });
      await service.create(TENANT_ID, input1);
      const created2 = await service.create(TENANT_ID, input2);

      const updateInput: UpdateInstitutionInput = { name: 'School A' };
      await expect(service.update(TENANT_ID, created2.id, updateInput)).rejects.toThrow(
        ConflictError,
      );
    });

    it('should allow updating name to the same name (no change)', async () => {
      const areaId = uuid();
      const input = validCreateInput({ name: 'My School', areaId });
      const created = await service.create(TENANT_ID, input);

      const updateInput: UpdateInstitutionInput = { name: 'My School' };
      const updated = await service.update(TENANT_ID, created.id, updateInput);

      expect(updated.name).toBe('My School');
    });

    it('should allow updating name when moving to a different area', async () => {
      const areaId1 = uuid();
      const areaId2 = uuid();
      const input1 = validCreateInput({ name: 'School X', areaId: areaId1 });
      const input2 = validCreateInput({ name: 'School X', areaId: areaId2 });
      await service.create(TENANT_ID, input1);
      const created2 = await service.create(TENANT_ID, input2);

      // Move created2 to areaId1 with a different name should work
      const updateInput: UpdateInstitutionInput = { name: 'School Y', areaId: areaId1 };
      const updated = await service.update(TENANT_ID, created2.id, updateInput);

      expect(updated.name).toBe('School Y');
      expect(updated.areaId).toBe(areaId1);
    });
  });

  describe('deactivate', () => {
    it('should deactivate an active institution', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      const deactivated = await service.deactivate(TENANT_ID, created.id, 'Closing permanently');

      expect(deactivated.status).toBe('INACTIVE');
      expect(deactivated.deactivationReason).toBe('Closing permanently');
    });

    it('should throw NotFoundError when institution does not exist', async () => {
      const fakeId = uuid();
      await expect(service.deactivate(TENANT_ID, fakeId, 'reason')).rejects.toThrow(NotFoundError);
    });

    it('should throw BusinessRuleError when institution is already inactive', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      // Deactivate once
      await service.deactivate(TENANT_ID, created.id, 'First deactivation');

      // Try to deactivate again
      await expect(
        service.deactivate(TENANT_ID, created.id, 'Second deactivation'),
      ).rejects.toThrow(BusinessRuleError);
      await expect(
        service.deactivate(TENANT_ID, created.id, 'Second deactivation'),
      ).rejects.toThrow('Institution is already inactive');
    });

    it('should throw NotFoundError when institution belongs to different tenant', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      const otherTenantId = uuid();
      await expect(service.deactivate(otherTenantId, created.id, 'reason')).rejects.toThrow(
        NotFoundError,
      );
    });

    // PRC-L323 (owner decision 2026-11-21): deactivate() refuses with a 409
    // carrying the counts while the institution still has active enrollments
    // or active staff assignments.
    it('should throw a 409 ConflictError with counts when the institution has active enrollments (PRC-L323)', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);
      repository.setEnrollmentCount(created.id, 3);

      const error = await service.deactivate(TENANT_ID, created.id, 'Closing').catch((e) => e);
      expect(error).toBeInstanceOf(ConflictError);
      expect(error.statusCode).toBe(409);
      expect(error.message).toContain('3 active enrollment(s)');
      expect(error.message).toContain('0 active staff assignment(s)');

      const stillActive = await service.getById(TENANT_ID, created.id);
      expect(stillActive.status).toBe('ACTIVE');
    });

    it('should refuse deactivation while staff hold active assignments (injected staff count, PRC-L323)', async () => {
      const calls: Array<[string, string]> = [];
      const guarded = new InstitutionService(repository, {
        countActiveStaffAssignments: async (tenantId, institutionId) => {
          calls.push([tenantId, institutionId]);
          return 2;
        },
      });
      const created = await guarded.create(TENANT_ID, validCreateInput());

      const error = await guarded.deactivate(TENANT_ID, created.id, 'Closing').catch((e) => e);
      expect(error).toBeInstanceOf(ConflictError);
      expect(error.statusCode).toBe(409);
      expect(error.message).toContain('0 active enrollment(s)');
      expect(error.message).toContain('2 active staff assignment(s)');
      expect(calls).toEqual([[TENANT_ID, created.id]]);
      expect((await guarded.getById(TENANT_ID, created.id)).status).toBe('ACTIVE');
    });

    it('should report both counts when enrollments and staff assignments are active (PRC-L323)', async () => {
      const created = await service.create(TENANT_ID, validCreateInput());
      repository.setEnrollmentCount(created.id, 4);
      repository.setStaffAssignmentCount(created.id, 5);

      await expect(service.deactivate(TENANT_ID, created.id, 'Closing')).rejects.toThrow(
        'Cannot deactivate institution: 4 active enrollment(s) and 5 active staff assignment(s)',
      );
    });

    it('should allow deactivation when there are no active enrollments (PRC-L323)', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);
      repository.setEnrollmentCount(created.id, 0);

      const deactivated = await service.deactivate(TENANT_ID, created.id, 'Closing');
      expect(deactivated.status).toBe('INACTIVE');
    });

    // PRC-L322: the in-memory repository's compare-and-swap directly proves
    // two concurrent readers racing a write cannot both land silently — the
    // stale-version writer loses instead of overwriting the winner's write
    // with no error.
    it('rejects a stale-version write once a fresher write has landed (PRC-L322)', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      // Two independent readers both capture the row at the same version
      // before either writes (simulating concurrent reads).
      const reader1Version = created.version;
      const reader2Version = created.version;
      expect(reader1Version).toBe(reader2Version);

      // Reader 1 wins the race: its compare-and-swap matches and lands.
      const afterFirstWrite = await repository.update(
        created.id,
        TENANT_ID,
        { deactivationReason: 'First writer' },
        reader1Version,
      );
      expect(afterFirstWrite).not.toBeNull();
      expect(afterFirstWrite?.version).toBe(reader1Version + 1);

      // Reader 2's stale version no longer matches the row's current
      // version — its write must be rejected (null), not silently applied.
      const afterSecondWrite = await repository.update(
        created.id,
        TENANT_ID,
        { deactivationReason: 'Second writer (stale)' },
        reader2Version,
      );
      expect(afterSecondWrite).toBeNull();

      const final = await service.getById(TENANT_ID, created.id);
      expect(final.deactivationReason).toBe('First writer');
    });

    // PRC-L322: InstitutionService.deactivate() must translate a
    // version-mismatch (null from repository.update) into ConflictError,
    // not the misleading NotFoundError the row's own existence check would
    // otherwise imply.
    it('should throw ConflictError (not NotFoundError) when deactivate loses an optimistic-lock race (PRC-L322)', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      const racingRepository: typeof repository = {
        ...repository,
        findById: repository.findById.bind(repository),
        update: async () => null, // simulates a concurrent writer winning the race
        countActiveEnrollments: repository.countActiveEnrollments.bind(repository),
        countActiveStaffAssignments: repository.countActiveStaffAssignments.bind(repository),
      } as unknown as typeof repository;
      const racingService = new InstitutionService(racingRepository);

      await expect(racingService.deactivate(TENANT_ID, created.id, 'reason')).rejects.toThrow(
        ConflictError,
      );
    });
  });

  describe('reactivate', () => {
    it('should reactivate an inactive institution and clear the deactivation reason', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);
      await service.deactivate(TENANT_ID, created.id, 'Wing paused');

      const reactivated = await service.reactivate(TENANT_ID, created.id);

      expect(reactivated.status).toBe('ACTIVE');
      expect(reactivated.deactivationReason).toBeNull();
      expect(await service.isActive(TENANT_ID, created.id)).toBe(true);
    });

    it('should throw BusinessRuleError when institution is already active', async () => {
      const created = await service.create(TENANT_ID, validCreateInput());

      await expect(service.reactivate(TENANT_ID, created.id)).rejects.toThrow(BusinessRuleError);
      await expect(service.reactivate(TENANT_ID, created.id)).rejects.toThrow(
        'Institution is already active',
      );
    });

    it('should throw NotFoundError when institution does not exist', async () => {
      await expect(service.reactivate(TENANT_ID, uuid())).rejects.toThrow(NotFoundError);
    });

    it('should throw NotFoundError when institution belongs to a different tenant', async () => {
      const created = await service.create(TENANT_ID, validCreateInput());
      await service.deactivate(TENANT_ID, created.id, 'Paused');

      await expect(service.reactivate(uuid(), created.id)).rejects.toThrow(NotFoundError);
    });
  });

  describe('getById', () => {
    it('should return an institution by ID', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      const found = await service.getById(TENANT_ID, created.id);

      expect(found).toBeDefined();
      expect(found.id).toBe(created.id);
      expect(found.name).toBe(input.name);
    });

    it('should throw NotFoundError when institution does not exist', async () => {
      const fakeId = uuid();
      await expect(service.getById(TENANT_ID, fakeId)).rejects.toThrow(NotFoundError);
    });

    it('should throw NotFoundError when institution belongs to different tenant', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      const otherTenantId = uuid();
      await expect(service.getById(otherTenantId, created.id)).rejects.toThrow(NotFoundError);
    });
  });

  describe('list', () => {
    it('should return paginated results', async () => {
      // Create 5 institutions
      for (let i = 0; i < 5; i++) {
        await service.create(TENANT_ID, validCreateInput({ name: `School ${i}` }));
      }

      const result = await service.list(TENANT_ID, {}, { page: 1, pageSize: 3 });

      expect(result.data).toHaveLength(3);
      expect(result.meta.page).toBe(1);
      expect(result.meta.pageSize).toBe(3);
      expect(result.meta.totalItems).toBe(5);
      expect(result.meta.totalPages).toBe(2);
    });

    it('should filter by area', async () => {
      const areaId = uuid();
      const otherAreaId = uuid();

      await service.create(TENANT_ID, validCreateInput({ name: 'In Area', areaId }));
      await service.create(
        TENANT_ID,
        validCreateInput({ name: 'Other Area', areaId: otherAreaId }),
      );

      const result = await service.list(TENANT_ID, { areaId }, { page: 1, pageSize: 20 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].areaId).toBe(areaId);
    });

    it('should filter by status', async () => {
      const input1 = validCreateInput({ name: 'Active School' });
      const input2 = validCreateInput({ name: 'Inactive School' });

      await service.create(TENANT_ID, input1);
      const created2 = await service.create(TENANT_ID, input2);
      await service.deactivate(TENANT_ID, created2.id, 'Closing');

      const activeResult = await service.list(
        TENANT_ID,
        { status: 'ACTIVE' },
        { page: 1, pageSize: 20 },
      );
      const inactiveResult = await service.list(
        TENANT_ID,
        { status: 'INACTIVE' },
        { page: 1, pageSize: 20 },
      );

      expect(activeResult.data).toHaveLength(1);
      expect(activeResult.data[0].name).toBe('Active School');
      expect(inactiveResult.data).toHaveLength(1);
      expect(inactiveResult.data[0].name).toBe('Inactive School');
    });

    it('should filter by search term (name or code)', async () => {
      await service.create(
        TENANT_ID,
        validCreateInput({ name: 'Springfield Elementary', code: 'SPR-001' }),
      );
      await service.create(
        TENANT_ID,
        validCreateInput({ name: 'Shelbyville High', code: 'SHV-001' }),
      );

      const result = await service.list(TENANT_ID, { search: 'spring' }, { page: 1, pageSize: 20 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].name).toBe('Springfield Elementary');
    });

    it('should search by code', async () => {
      await service.create(TENANT_ID, validCreateInput({ name: 'School A', code: 'ABC-123' }));
      await service.create(TENANT_ID, validCreateInput({ name: 'School B', code: 'XYZ-789' }));

      const result = await service.list(TENANT_ID, { search: 'ABC' }, { page: 1, pageSize: 20 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].code).toBe('ABC-123');
    });

    it('should only return institutions for the specified tenant', async () => {
      const tenant1 = uuid();
      const tenant2 = uuid();

      await service.create(tenant1, validCreateInput({ name: 'Tenant 1 School' }));
      await service.create(tenant2, validCreateInput({ name: 'Tenant 2 School' }));

      const result = await service.list(tenant1, {}, { page: 1, pageSize: 20 });

      expect(result.data).toHaveLength(1);
      expect(result.data[0].name).toBe('Tenant 1 School');
    });

    it('should return empty results when no institutions match', async () => {
      const result = await service.list(TENANT_ID, {}, { page: 1, pageSize: 20 });

      expect(result.data).toHaveLength(0);
      expect(result.meta.totalItems).toBe(0);
      expect(result.meta.totalPages).toBe(0);
    });
  });

  describe('isActive', () => {
    it('should return true for an active institution', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);

      const active = await service.isActive(TENANT_ID, created.id);
      expect(active).toBe(true);
    });

    it('should return false for an inactive institution', async () => {
      const input = validCreateInput();
      const created = await service.create(TENANT_ID, input);
      await service.deactivate(TENANT_ID, created.id, 'Closing');

      const active = await service.isActive(TENANT_ID, created.id);
      expect(active).toBe(false);
    });

    it('should return false for a non-existent institution', async () => {
      const active = await service.isActive(TENANT_ID, uuid());
      expect(active).toBe(false);
    });
  });
});
