import { beforeEach, describe, expect, it, vi } from 'vitest';

const listAreaTree = vi.fn();
const getInstitutionLookups = vi.fn();
vi.mock('./api', () => ({
  listAreaTree: () => listAreaTree(),
  getInstitutionLookups: () => getInstitutionLookups(),
}));

import {
  CATALOGUE_LOOKUP_ERROR,
  loadAreaOptions,
  loadInstitutionFormLookups,
  loadOwnershipOptions,
  loadSectorOptions,
  loadTypeOptions,
} from './lookups';

const CATALOGUE = {
  types: [
    {
      id: '00000000-0000-4000-8000-000000000013',
      kind: 'type',
      code: 'pre_primary',
      name: 'Pre-Primary',
    },
    {
      id: '00000000-0000-4000-8000-000000000010',
      kind: 'type',
      code: 'primary',
      name: 'Primary School',
    },
  ],
  sectors: [
    { id: '00000000-0000-4000-8000-000000000020', kind: 'sector', code: 'public', name: 'Public' },
  ],
  ownerships: [
    { id: '00000000-0000-4000-8000-000000000032', kind: 'ownership', code: 'mixed', name: 'Mixed' },
  ],
};

describe('PRC-M155 institution lookups never invent areas', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    getInstitutionLookups.mockResolvedValue(CATALOGUE);
  });

  it('areas API failure -> no fake areas, error reported for the form', async () => {
    listAreaTree.mockRejectedValue(new Error('500'));
    const lookups = await loadInstitutionFormLookups();
    expect(lookups.areas).toEqual([]);
    expect(lookups.lookupErrors).toEqual(['areas']);
    expect(await loadAreaOptions()).toEqual([]);
  });

  it('empty area tree is empty, not placeholder ids', async () => {
    listAreaTree.mockResolvedValue([]);
    const lookups = await loadInstitutionFormLookups();
    expect(lookups.areas).toEqual([]);
    expect(lookups.lookupErrors).toEqual([]);
    expect(JSON.stringify(lookups.areas)).not.toContain('00000000-');
  });

  it('flattens the real area tree', async () => {
    listAreaTree.mockResolvedValue([
      { id: 'a1', name: 'State', children: [{ id: 'a2', name: 'District', children: [] }] },
    ]);
    const lookups = await loadInstitutionFormLookups();
    expect(lookups.areas.map((a) => a.id)).toEqual(['a1', 'a2']);
  });
});

describe('PRC-M155 type/sector/ownership come from the backend catalogue', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    listAreaTree.mockResolvedValue([]);
    getInstitutionLookups.mockReset();
  });

  it('uses the catalogue served by GET /institutions/lookups, in its order', async () => {
    getInstitutionLookups.mockResolvedValue(CATALOGUE);
    const lookups = await loadInstitutionFormLookups();
    expect(lookups.types).toEqual([
      { id: '00000000-0000-4000-8000-000000000013', name: 'Pre-Primary' },
      { id: '00000000-0000-4000-8000-000000000010', name: 'Primary School' },
    ]);
    expect(lookups.sectors).toEqual([
      { id: '00000000-0000-4000-8000-000000000020', name: 'Public' },
    ]);
    expect(lookups.ownerships).toEqual([
      { id: '00000000-0000-4000-8000-000000000032', name: 'Mixed' },
    ]);
    expect(lookups.lookupErrors).toEqual([]);
    expect(getInstitutionLookups).toHaveBeenCalledTimes(1);
  });

  it('catalogue failure -> empty lists and an error for the form, never hard-coded options', async () => {
    getInstitutionLookups.mockRejectedValue(new Error('503'));
    const lookups = await loadInstitutionFormLookups();
    expect(lookups.types).toEqual([]);
    expect(lookups.sectors).toEqual([]);
    expect(lookups.ownerships).toEqual([]);
    expect(lookups.lookupErrors).toEqual([CATALOGUE_LOOKUP_ERROR]);
    expect(await loadTypeOptions()).toEqual([]);
    expect(await loadSectorOptions()).toEqual([]);
    expect(await loadOwnershipOptions()).toEqual([]);
  });
});
