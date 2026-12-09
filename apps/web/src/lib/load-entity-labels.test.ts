/**
 * PRC-M083: label maps resolve ids beyond the first directory page by id
 * instead of falling back to truncated UUIDs.
 * PRC-M156: student picker labels never expose nationalId.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
const api = vi.hoisted(() => ({
  listStudents: vi.fn(),
  listStudentPicker: vi.fn(),
  getStudent: vi.fn(),
  listStaff: vi.fn(),
  getStaff: vi.fn(),
}));
vi.mock('@/lib/api/students', () => ({
  listStudents: api.listStudents,
  listStudentPicker: api.listStudentPicker,
  getStudent: api.getStudent,
}));
vi.mock('@/lib/api/staff', () => ({ listStaff: api.listStaff, getStaff: api.getStaff }));
vi.mock('@/lib/api/institutions', () => ({ listInstitutions: vi.fn(async () => []) }));
import {
  loadStaffLabelMap,
  loadStaffOptions,
  loadStudentDirectory,
  loadStudentLabelMap,
  loadStudentLabelsForIds,
  loadStudentOptions,
  withPersonLabels,
} from './load-entity-labels';

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
});

const page = Array.from({ length: 100 }, (_, i) => ({
  id: `s-${i}`,
  firstName: 'Student',
  lastName: String(i),
  nationalId: null,
}));
describe('AIT-T12-004/005/006 domain student picker fallback', () => {
  it('uses the domain picker when GET /students gives nothing (no student grant)', async () => {
    api.listStudents.mockResolvedValue({ data: [], meta: { totalItems: 0, totalPages: 0 } });
    api.listStudentPicker.mockResolvedValue({
      data: [
        {
          id: 's-1',
          firstName: 'Asha',
          lastName: 'Rao',
          admissionNumber: 'ADM-7',
          className: '8-A',
        },
      ],
      meta: { page: 1, pageSize: 100, totalItems: 1, totalPages: 1 },
    });
    const options = await loadStudentOptions('fees');
    expect(api.listStudentPicker).toHaveBeenCalledWith('fees', { page: 1, pageSize: 100 });
    expect(options).toEqual([
      { id: 's-1', label: expect.stringContaining('Asha Rao'), searchText: 'Asha Rao ADM-7 8-A' },
    ]);
    expect(options[0]?.label).toContain('ADM-7');
  });
  it('keeps GET /students when it answers, and never calls the picker without a scope', async () => {
    api.listStudents.mockResolvedValue({ data: page.slice(0, 2), meta: { totalPages: 1 } });
    expect(await loadStudentOptions('library')).toHaveLength(2);
    api.listStudents.mockResolvedValue({ data: [], meta: { totalPages: 0 } });
    expect(await loadStudentOptions()).toEqual([]);
    expect(api.listStudentPicker).not.toHaveBeenCalled();
  });
});
describe('load-entity-labels (PRC-M083)', () => {
  it('resolves candidate N+1 beyond the capped page by id', async () => {
    api.listStudents.mockResolvedValue({ data: page, meta: { totalItems: 101 } });
    api.getStudent.mockImplementation(async (id: string) =>
      id === 's-100' ? { id, firstName: 'Late', lastName: 'Joiner', nationalId: null } : null,
    );
    const labels = await loadStudentLabelMap(['s-1', 's-100', 'missing']);
    expect(labels.get('s-1')).toBe('Student 1');
    expect(labels.get('s-100')).toBe('Late Joiner');
    expect(labels.has('missing')).toBe(false);
    // Only misses are fetched individually.
    expect(api.getStudent).toHaveBeenCalledTimes(2);
  });
  it('reports directory size so pickers can show a truncation notice', async () => {
    api.listStudents.mockResolvedValue({ data: page, meta: { totalItems: 3000 } });
    const dir = await loadStudentDirectory();
    expect(dir.options).toHaveLength(100);
    expect(dir.total).toBe(3000);
  });
  it('person labels fall back from student to staff', async () => {
    api.getStudent.mockResolvedValue(null);
    api.getStaff.mockResolvedValue({
      id: 't-1',
      firstName: 'Tara',
      lastName: 'K',
      position: 'TGT',
    });
    const labels = await withPersonLabels(new Map(), ['t-1']);
    expect(labels.get('t-1')).toBe('TGT · Tara K');
  });
});

function student(i: number) {
  return {
    id: `s-${i}`,
    firstName: 'Kid',
    lastName: String(i),
    nationalId: `NID-SECRET-${i}`,
    customData: { admissionNumber: `ADM-${i}` },
  };
}

describe('PRC-M156 student picker labels', () => {
  beforeEach(() => {
    const all = Array.from({ length: 250 }, (_, i) => student(i + 1));
    api.listStudents.mockImplementation(
      async ({ page, pageSize }: { page: number; pageSize: number }) => ({
        data: all.slice((page - 1) * pageSize, page * pageSize),
        meta: { page, pageSize, totalItems: 250, totalPages: Math.ceil(250 / pageSize) },
      }),
    );
  });

  it('never puts nationalId in label or searchText', async () => {
    const options = await loadStudentOptions();
    for (const option of options) {
      expect(option.label).not.toContain('NID-SECRET');
      expect(option.searchText ?? '').not.toContain('NID-SECRET');
    }
    expect(options[0]!.label).toBe('ADM-1 · Kid 1');
  });
  it('a tenant with 250 students can select student #200', async () => {
    const options = await loadStudentOptions();
    expect(options).toHaveLength(250);
    expect(options.find((o) => o.searchText?.includes('ADM-200'))?.id).toBe('s-200');
  });
  it('id-based labels also omit nationalId', async () => {
    api.getStudent.mockResolvedValue(student(7));
    const labels = await loadStudentLabelsForIds(['s-7']);
    expect(labels.get('s-7')).toBe('ADM-7 · Kid 7');
  });
  // HN-F2: the per-id fallback for ids missing from the directory pages put the national
  // ID into the label (formatPersonLabel(first, last, nationalId)).
  it('HN-F2: per-id student fallback labels use the display code, never nationalId', async () => {
    api.listStudents.mockResolvedValue({ data: [], meta: { totalItems: 0, totalPages: 0 } });
    api.getStudent.mockImplementation(async (id: string) =>
      id === 's-7' ? student(7) : { ...student(8), customData: {} },
    );
    const labels = await loadStudentLabelMap(['s-7', 's-8']);
    expect(labels.get('s-7')).toBe('ADM-7 · Kid 7');
    expect(labels.get('s-8')).toBe('Kid 8');
    expect([...labels.values()].join(' ')).not.toContain('NID-SECRET');
  });
  it('HN-F2: person fallback labels for a student never carry nationalId', async () => {
    api.getStudent.mockImplementation(async (id: string) =>
      id === 's-7' ? student(7) : { ...student(8), customData: {} },
    );
    const labels = await withPersonLabels(new Map(), ['s-7', 's-8']);
    expect(labels.get('s-7')).toBe('ADM-7 · Kid 7');
    expect(labels.get('s-8')).toBe('Kid 8');
    expect([...labels.values()].join(' ')).not.toContain('NID-SECRET');
  });
  it('loadStudentDirectory omits nationalId from label and searchText', async () => {
    api.listStudents.mockImplementation(
      async ({ page = 1, pageSize }: { page?: number; pageSize: number }) => {
        const all = Array.from({ length: 250 }, (_, i) => student(i + 1));
        return {
          data: all.slice((page - 1) * pageSize, page * pageSize),
          meta: { page, pageSize, totalItems: 250, totalPages: Math.ceil(250 / pageSize) },
        };
      },
    );
    const dir = await loadStudentDirectory();
    expect(dir.total).toBe(250);
    expect(dir.options.length).toBeGreaterThan(0);
    for (const option of dir.options) {
      expect(option.label).not.toContain('NID-SECRET');
      expect(option.searchText ?? '').not.toContain('NID-SECRET');
    }
    expect(dir.options[0]!.label).toBe('ADM-1 · Kid 1');
    expect(dir.options[0]!.searchText).toBe('Kid 1 ADM-1');
  });
});
// T-O1b: the driver picker read one page of 100 staff, so staff #101+ could not be picked.
describe('T-O1b staff picker options follow every page', () => {
  const allStaff = Array.from({ length: 250 }, (_, i) => ({
    id: `t-${i + 1}`,
    firstName: 'Staff',
    lastName: String(i + 1),
    position: 'Driver',
  }));
  beforeEach(() => {
    api.listStaff.mockImplementation(
      async ({ page = 1, pageSize = 20 }: { page?: number; pageSize?: number }) => ({
        data: allStaff.slice((page - 1) * pageSize, page * pageSize),
        meta: { page, pageSize, totalItems: 250, totalPages: Math.ceil(250 / pageSize) },
      }),
    );
  });
  it('a tenant with 250 staff can select staff #200', async () => {
    const options = await loadStaffOptions();
    expect(options).toHaveLength(250);
    expect(options.find((o) => o.id === 't-200')?.searchText).toBe('Staff 200 Driver');
    expect(api.listStaff.mock.calls.map(([filters]) => filters)).toEqual([
      { page: 1, pageSize: 100 },
      { page: 2, pageSize: 100 },
      { page: 3, pageSize: 100 },
    ]);
  });
  it('keeps the pages read when a later page comes back empty (failed read)', async () => {
    api.listStaff.mockImplementation(async ({ page = 1 }: { page?: number }) =>
      page === 1
        ? { data: allStaff.slice(0, 100), meta: { totalItems: 250, totalPages: 3 } }
        : { data: [], meta: { totalItems: 0, totalPages: 0 } },
    );
    expect(await loadStaffOptions()).toHaveLength(100);
  });
});

describe('PRC-L231 id-scoped label maps do not walk the directory', () => {
  const fullPage = (offset: number) =>
    Array.from({ length: 100 }, (_, i) => ({
      id: `s-${offset + i}`,
      firstName: 'Student',
      lastName: String(offset + i),
      nationalId: null,
    }));

  it('labels the given ids from the first page plus per-id lookups', async () => {
    api.listStudents.mockImplementation(async ({ page = 1 }: { page?: number }) => ({
      data: fullPage((page - 1) * 100),
      meta: { totalItems: 3000, totalPages: 30 },
    }));
    api.getStudent.mockImplementation(async (id: string) =>
      id === 's-2500' ? { id, firstName: 'Late', lastName: 'Student', customData: {} } : null,
    );
    const labels = await loadStudentLabelMap(['s-5', 's-2500']);
    expect(api.listStudents).toHaveBeenCalledTimes(1);
    expect(api.getStudent).toHaveBeenCalledTimes(1);
    expect(api.getStudent).toHaveBeenCalledWith('s-2500');
    expect(labels.get('s-5')).toBe('Student 5');
    expect(labels.get('s-2500')).toBe('Late Student');
  });

  // Review blocker: an unpaged list (PHI access log, allergies, ...) with more off-page
  // ids than the 200-lookup cap showed "Unknown student" for the excess.
  it('walks the full directory when more than 200 shown ids are off the first page', async () => {
    api.listStudents.mockImplementation(async ({ page = 1 }: { page?: number }) => ({
      data: page <= 30 ? fullPage((page - 1) * 100) : [],
      meta: { totalItems: 3000, totalPages: 30 },
    }));
    api.getStudent.mockResolvedValue(null);
    const offPage = Array.from({ length: 350 }, (_, i) => `s-${1000 + i}`);
    const labels = await loadStudentLabelMap(['s-5', ...offPage]);
    expect(labels.get('s-5')).toBe('Student 5');
    for (const id of offPage) expect(labels.get(id)).toBe(`Student ${id.slice(2)}`);
    // First page, then the full walk (30 pages); nothing left to look up by id.
    expect(api.listStudents).toHaveBeenCalledTimes(31);
    expect(api.getStudent).not.toHaveBeenCalled();
  });

  it('walks the full staff directory when more than 200 shown ids are off the first page', async () => {
    const staffPage = (offset: number) =>
      Array.from({ length: 100 }, (_, i) => ({
        id: `t-${offset + i}`,
        firstName: 'Staff',
        lastName: String(offset + i),
        position: 'TGT',
      }));
    api.listStaff.mockImplementation(async ({ page = 1 }: { page?: number }) => ({
      data: page <= 5 ? staffPage((page - 1) * 100) : [],
      meta: { totalItems: 500, totalPages: 5 },
    }));
    api.getStaff.mockResolvedValue(null);
    const offPage = Array.from({ length: 320 }, (_, i) => `t-${150 + i}`);
    const labels = await loadStaffLabelMap(offPage);
    for (const id of offPage) expect(labels.get(id)).toBe(`TGT · Staff ${id.slice(2)}`);
    expect(api.getStaff).not.toHaveBeenCalled();
  });

  it('still builds the full map when no ids are given', async () => {
    api.listStudents.mockImplementation(async ({ page = 1 }: { page?: number }) => ({
      data: page <= 3 ? fullPage((page - 1) * 100) : [],
      meta: { totalItems: 300, totalPages: 3 },
    }));
    const labels = await loadStudentLabelMap();
    expect(api.listStudents).toHaveBeenCalledTimes(3);
    expect(labels.size).toBe(300);
  });
});
