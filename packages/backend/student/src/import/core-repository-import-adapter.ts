/**
 * Adapts the core {@link CoreStudentRepository} (Prisma / in-memory, RLS-safe)
 * to the flat {@link ImportStudentRepository} contract the bulk importer uses,
 * so `/students/import` writes land in the same store as `/students` (G-701).
 */
import { randomUUID } from 'node:crypto';

import { NotFoundError } from '@proctira/common';

import { admissionNoOf } from '../admission-number.js';
import type {
  StudentEntity,
  StudentImportMatchKeys,
  StudentRepository as CoreStudentRepository,
} from '../student-repository.js';

import type {
  ImportBulkOps,
  StudentRecord,
  StudentRepository as ImportStudentRepository,
} from './types.js';

function primaryContact(entity: StudentEntity, type: string): string | null {
  const contacts = entity.contacts.filter((c) => c.type === type);
  const primary = contacts.find((c) => c.isPrimary) ?? contacts[0];
  return primary?.value ?? null;
}

function toRecord(entity: StudentEntity): StudentRecord {
  const guardian = entity.guardians[0];
  const customData = entity.customData ?? {};
  const rawInstitutionCode = customData['institutionCode'];
  const institutionCode = typeof rawInstitutionCode === 'string' ? rawInstitutionCode : null;
  return {
    id: entity.id,
    tenantId: entity.tenantId,
    firstName: entity.firstName,
    lastName: entity.lastName,
    dateOfBirth: entity.dateOfBirth,
    gender: entity.gender || null,
    nationalId: entity.nationalId,
    nationality: entity.nationality,
    contactPhone: primaryContact(entity, 'phone'),
    contactEmail: primaryContact(entity, 'email'),
    guardianName: guardian ? `${guardian.firstName} ${guardian.lastName}`.trim() : null,
    guardianPhone: guardian?.contactPhone ?? null,
    institutionCode,
    customData: Object.keys(customData).length > 0 ? customData : null,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

function splitName(full: string): { firstName: string; lastName: string } {
  const parts = full.trim().split(/\s+/);
  const firstName = parts.shift() ?? '';
  return { firstName, lastName: parts.join(' ') };
}

type RecordInput = Partial<Omit<StudentRecord, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>>;

function toEntityPatch(data: RecordInput): Partial<StudentEntity> {
  const patch: Partial<StudentEntity> = {};
  if (data.firstName !== undefined) patch.firstName = data.firstName;
  if (data.lastName !== undefined) patch.lastName = data.lastName;
  if (data.dateOfBirth !== undefined) patch.dateOfBirth = data.dateOfBirth;
  if (data.gender !== undefined) patch.gender = data.gender ?? '';
  if (data.nationalId !== undefined) patch.nationalId = data.nationalId;
  if (data.nationality !== undefined) patch.nationality = data.nationality;

  const contacts: StudentEntity['contacts'] = [];
  if (data.contactPhone)
    contacts.push({ type: 'phone', value: data.contactPhone, isPrimary: true });
  if (data.contactEmail)
    contacts.push({ type: 'email', value: data.contactEmail, isPrimary: true });
  if (contacts.length > 0) patch.contacts = contacts;

  if (data.guardianName) {
    const { firstName, lastName } = splitName(data.guardianName);
    patch.guardians = [
      {
        id: randomUUID(),
        firstName,
        lastName,
        relationship: 'guardian',
        ...(data.guardianPhone ? { contactPhone: data.guardianPhone } : {}),
      },
    ];
  }

  const customData: Record<string, unknown> = { ...(data.customData ?? {}) };
  if (data.institutionCode) customData['institutionCode'] = data.institutionCode;
  if (Object.keys(customData).length > 0 || data.customData !== undefined) {
    patch.customData = customData;
  }
  return patch;
}

function fullNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * M1-I3: an import row names one guardian. Update that guardian's phone when
 * the name matches a stored guardian (keeping id, relationship and email), or
 * add the row's guardian; every other guardian is kept.
 */
function mergeGuardians(
  stored: StudentEntity['guardians'],
  guardianName: string,
  guardianPhone: string | null | undefined,
): StudentEntity['guardians'] {
  const key = fullNameKey(guardianName);
  const index = stored.findIndex((g) => fullNameKey(`${g.firstName} ${g.lastName}`) === key);
  if (index >= 0) {
    if (!guardianPhone) return stored;
    return stored.map((g, i) => (i === index ? { ...g, contactPhone: guardianPhone } : g));
  }
  const { firstName, lastName } = splitName(guardianName);
  return [
    ...stored,
    {
      id: randomUUID(),
      firstName,
      lastName,
      relationship: 'guardian',
      ...(guardianPhone ? { contactPhone: guardianPhone } : {}),
    },
  ];
}

/**
 * M1-I2 / M1-I3: an "Update existing records" row changes only the columns it
 * carries. `customData` keys are merged over the stored ones (the admission
 * number survives an `institution_code` column) and guardians are merged, not
 * replaced.
 */
function toUpdatePatch(current: StudentEntity, data: RecordInput): Partial<StudentEntity> {
  const patch = toEntityPatch(data);
  if (patch.customData !== undefined) {
    patch.customData = { ...(current.customData ?? {}), ...patch.customData };
  }
  if (data.guardianName) {
    patch.guardians = mergeGuardians(current.guardians, data.guardianName, data.guardianPhone);
  }
  return patch;
}

export class CoreRepositoryImportAdapter implements ImportStudentRepository {
  /** PRC-M384: present only when the core store can run one DB transaction. */
  readonly bulkImport?: (tenantId: string, ops: ImportBulkOps) => Promise<{ createdIds: string[] }>;

  /** PRT-T09-6: present only when the core store has a set-based duplicate lookup. */
  readonly findImportMatches?: (
    tenantId: string,
    keys: StudentImportMatchKeys,
  ) => Promise<StudentRecord[]>;

  constructor(private readonly core: CoreStudentRepository) {
    const bulk = core.bulkWrite?.bind(core);
    if (bulk) {
      this.bulkImport = async (tenantId, ops) => {
        // M1-I2/I3: merge over the stored row; the batch is conditional on that
        // row's updatedAt, so a concurrent edit aborts it (409) instead of being lost.
        const updates = [];
        for (const { id, data } of ops.updates) {
          const current = await this.core.findById(id, tenantId);
          if (!current) throw new NotFoundError(`Student with id '${id}' not found`);
          updates.push({
            id,
            data: toUpdatePatch(current, data),
            expectedUpdatedAt: current.updatedAt,
          });
        }
        // PRC-M547 / PRT-T09-7: the store issues admission numbers in row order
        // inside the batch transaction, so a failed batch burns none.
        const creates = ops.creates.map((data) => this.toEntityInput(tenantId, data));
        const result = await bulk(tenantId, { creates, updates, allocateAdmissionNumbers: true });
        return { createdIds: result.created.map((e) => e.id) };
      };
    }
    const matches = core.findImportMatches?.bind(core);
    if (matches) {
      this.findImportMatches = async (tenantId, keys) =>
        (await matches(tenantId, keys)).map(toRecord);
    }
  }

  private async toNewEntity(
    tenantId: string,
    data: Omit<StudentRecord, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>,
  ) {
    const entity = this.toEntityInput(tenantId, data);
    // PRC-M547: issue an admission number like StudentService.create (W2-SIS-01).
    const admissionNo =
      admissionNoOf(entity.customData) ?? (await this.core.allocateAdmissionNumber(tenantId));
    entity.customData = { ...entity.customData, admissionNo, admissionNumber: admissionNo };
    return entity;
  }

  private toEntityInput(
    tenantId: string,
    data: Omit<StudentRecord, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>,
  ): Omit<StudentEntity, 'createdAt' | 'updatedAt'> {
    const patch = toEntityPatch(data);
    const customData: Record<string, unknown> = { ...(patch.customData ?? {}) };
    const admissionNo = admissionNoOf(customData);
    if (admissionNo) {
      customData['admissionNo'] = admissionNo;
      customData['admissionNumber'] = admissionNo;
    }
    return {
      id: randomUUID(),
      tenantId,
      firstName: data.firstName,
      lastName: data.lastName,
      dateOfBirth: data.dateOfBirth,
      gender: data.gender ?? '',
      nationalId: data.nationalId,
      nationality: data.nationality,
      contacts: patch.contacts ?? [],
      guardians: patch.guardians ?? [],
      identityDocuments: [],
      customData,
    };
  }

  async findById(tenantId: string, id: string): Promise<StudentRecord | null> {
    const entity = await this.core.findById(id, tenantId);
    return entity ? toRecord(entity) : null;
  }

  async findByNationalId(tenantId: string, nationalId: string): Promise<StudentRecord | null> {
    const entity = await this.core.findByNationalId(nationalId, tenantId);
    return entity ? toRecord(entity) : null;
  }

  async findByNameAndDob(
    tenantId: string,
    firstName: string,
    lastName: string,
    dateOfBirth: string,
  ): Promise<StudentRecord[]> {
    const first = firstName.trim().toLowerCase();
    const last = lastName.trim().toLowerCase();
    const page = await this.core.search(tenantId, `${firstName} ${lastName}`.trim(), {
      page: 1,
      pageSize: 100,
    });
    return page.data
      .filter(
        (s) =>
          s.firstName.trim().toLowerCase() === first &&
          s.lastName.trim().toLowerCase() === last &&
          s.dateOfBirth === dateOfBirth,
      )
      .map(toRecord);
  }

  async create(
    tenantId: string,
    data: Omit<StudentRecord, 'id' | 'tenantId' | 'createdAt' | 'updatedAt'>,
  ): Promise<StudentRecord> {
    const entity = await this.core.create(await this.toNewEntity(tenantId, data));
    return toRecord(entity);
  }

  async update(tenantId: string, id: string, data: RecordInput): Promise<StudentRecord> {
    const current = await this.core.findById(id, tenantId);
    const entity = current
      ? await this.core.update(id, tenantId, toUpdatePatch(current, data), {
          expectedUpdatedAt: current.updatedAt,
        })
      : null;
    if (!entity) {
      throw new Error(`Student with id '${id}' not found in tenant '${tenantId}'`);
    }
    return toRecord(entity);
  }

  async nationalIdExists(tenantId: string, nationalId: string): Promise<boolean> {
    return (await this.findByNationalId(tenantId, nationalId)) !== null;
  }

  async delete(tenantId: string, id: string): Promise<boolean> {
    return this.core.delete(id, tenantId);
  }
}
