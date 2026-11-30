import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

// S-D3: the page loaded the staff directory for table labels but never passed
// it to the assign form, so the form said "Staff directory is unavailable"
// and Assign substitute stayed disabled.

vi.mock('@/lib/auth/domain-route-access', () => ({
  hasDashboardDomainRouteAccess: vi.fn(async () => true),
}));
vi.mock('@/lib/api/timetable', () => ({
  listSubstitutions: vi.fn(async () => ({ ok: true, data: [] })),
  listMeetings: vi.fn(async () => ({
    ok: true,
    data: [
      { id: 'meet-1', dayOfWeek: 1, sectionId: 'sec-1', staffId: 'staff-1', status: 'active' },
      { id: 'meet-2', dayOfWeek: 2, sectionId: 'sec-1', staffId: 'staff-1', status: 'inactive' },
      { id: 'meet-3', dayOfWeek: 3, sectionId: 'sec-1', staffId: 'staff-2', status: 'cancelled' },
    ],
  })),
}));
vi.mock('@/lib/load-entity-labels', () => {
  const options = [
    { id: 'staff-1', label: 'Asha Rao (Teacher)', searchText: 'Asha Rao Teacher' },
    { id: 'staff-2', label: 'Ravi Menon (Teacher)', searchText: 'Ravi Menon Teacher' },
  ];
  return {
    loadStaffOptions: vi.fn(async () => options),
    loadStaffLabelMap: vi.fn(async () => new Map(options.map((o) => [o.id, o.label]))),
  };
});
// UATENV-D41: per-institution staff (active assignment there, PRC-M101).
vi.mock('@/lib/api/staff', () => ({
  listAllStaffResult: vi.fn(async () => ({ ok: true, items: [], truncated: false, totalItems: 0 })),
}));
vi.mock('@/app/(dashboard)/timetable-actions', () => ({
  createSubstitutionAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }),
}));

import { listMeetings } from '@/lib/api/timetable';
import { listAllStaffResult } from '@/lib/api/staff';
import StaffSubstitutionsPage from './page';

describe('StaffSubstitutionsPage assign form (S-D3)', () => {
  it('lists the staff directory in the substitute picker and enables Assign', async () => {
    render(await StaffSubstitutionsPage());

    const picker = screen.getByTestId('substitute-staff');
    expect(within(picker).getByRole('option', { name: 'Asha Rao (Teacher)' })).toBeTruthy();
    expect(within(picker).getByRole('option', { name: 'Ravi Menon (Teacher)' })).toBeTruthy();
    expect(screen.queryByText(/Staff directory is unavailable/i)).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'Assign substitute' }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('offers only active meetings, since the gateway refuses the others (UATENV-D37)', async () => {
    render(await StaffSubstitutionsPage());
    const slot = screen.getByRole('combobox', { name: 'Meeting slot' }) as HTMLSelectElement;
    expect(Array.from(slot.options).map((o) => o.value)).toEqual(['meet-1']);
  });
});

describe('StaffSubstitutionsPage substitute picker per institution (UATENV-D41)', () => {
  const meetingsAtTwoInstitutions = {
    ok: true as const,
    data: [
      {
        id: 'meet-mv',
        institutionId: 'inst-mv',
        dayOfWeek: 1,
        sectionId: 'sec-1',
        staffId: 'staff-1',
        status: 'active',
      },
      {
        id: 'meet-pv',
        institutionId: 'inst-pv',
        dayOfWeek: 2,
        sectionId: 'sec-2',
        staffId: 'staff-2',
        status: 'active',
      },
    ],
  } as unknown as Awaited<ReturnType<typeof listMeetings>>;
  type StaffResult = Awaited<ReturnType<typeof listAllStaffResult>>;
  const staffAt = (institutionId: string) =>
    ({
      ok: true,
      items: [
        institutionId === 'inst-mv'
          ? { id: 'staff-1', firstName: 'Asha', lastName: 'Rao' }
          : { id: 'staff-2', firstName: 'Ravi', lastName: 'Menon' },
      ],
      truncated: false,
      totalItems: 1,
    }) as unknown as StaffResult;
  const optionValues = () =>
    Array.from((screen.getByTestId('substitute-staff') as HTMLSelectElement).options).map(
      (o) => o.value,
    );

  it("offers only staff assigned at the selected meeting's institution", async () => {
    vi.mocked(listMeetings).mockResolvedValueOnce(meetingsAtTwoInstitutions);
    vi.mocked(listAllStaffResult).mockImplementation(async (opts) =>
      staffAt(typeof opts === 'object' ? (opts.institutionId ?? '') : ''),
    );
    render(await StaffSubstitutionsPage());
    expect(listAllStaffResult).toHaveBeenCalledWith({ institutionId: 'inst-mv' });
    expect(listAllStaffResult).toHaveBeenCalledWith({ institutionId: 'inst-pv' });
    expect(optionValues()).toEqual(['staff-1']);
    expect(
      screen.getByText(
        "Only staff with an active assignment at this meeting's institution are listed.",
      ),
    ).toBeTruthy();
    fireEvent.change(screen.getByRole('combobox', { name: 'Meeting slot' }), {
      target: { value: 'meet-pv' },
    });
    expect(optionValues()).toEqual(['staff-2']);
    expect((screen.getByTestId('substitute-staff') as HTMLSelectElement).value).toBe('staff-2');
  });

  it('says why no substitute is offered when nobody is assigned at that institution', async () => {
    vi.mocked(listMeetings).mockResolvedValueOnce(meetingsAtTwoInstitutions);
    vi.mocked(listAllStaffResult).mockResolvedValue({
      ok: true,
      items: [],
      truncated: false,
      totalItems: 0,
    });
    render(await StaffSubstitutionsPage());
    expect(screen.queryByTestId('substitute-staff')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe(
      "No staff have an active assignment at this meeting's institution, so no substitute can be offered. Add an assignment on a staff profile first.",
    );
    expect(
      (screen.getByRole('button', { name: 'Assign substitute' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it('shows an error, not an empty list, when that institution staff read fails', async () => {
    vi.mocked(listMeetings).mockResolvedValueOnce(meetingsAtTwoInstitutions);
    vi.mocked(listAllStaffResult).mockResolvedValue({
      ok: false,
      kind: 'unavailable',
      status: 503,
      error: 'Gateway unavailable',
    } as unknown as StaffResult);
    render(await StaffSubstitutionsPage());
    expect(screen.queryByTestId('substitute-staff')).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(
      "The staff list for this meeting's institution could not be loaded. Reload the page to try again.",
    );
    expect(
      (screen.getByRole('button', { name: 'Assign substitute' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
