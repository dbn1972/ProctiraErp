/**
 * @vitest-environment jsdom
 *
 * PRC-L240 — the counselling, nurse-incident and vaccination create forms mark
 * each invalid field aria-invalid and point it at its own error message, the
 * same way the allergy form does, instead of one form-level alert.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
const actions = vi.hoisted(() => ({
  createCounsellingSessionAction: vi.fn(),
  createNurseIncidentAction: vi.fn(),
  createVaccinationAction: vi.fn(),
}));
vi.mock('../actions', () => actions);

import { CreateCounsellingSessionForm } from './create-counselling-session-form';
import { CreateNurseIncidentForm } from './create-nurse-incident-form';
import { CreateVaccinationForm } from './create-vaccination-form';

afterEach(cleanup);

const STUDENTS = JSON.stringify([{ id: '11111111-1111-4111-8111-111111111111', label: 'Asha' }]);
const STAFF = JSON.stringify([{ id: '22222222-2222-4222-8222-222222222222', label: 'Ravi' }]);
const SCHOOLS = JSON.stringify([{ id: '33333333-3333-4333-8333-333333333333', label: 'SCH1' }]);

function expectFieldErrors(ids: string[]) {
  for (const id of ids) {
    const control = document.getElementById(id);
    expect(control, id).not.toBeNull();
    expect(control!.getAttribute('aria-invalid'), id).toBe('true');
    expect(control!.getAttribute('aria-describedby') ?? '', id).toContain(`${id}-error`);
    const message = document.getElementById(`${id}-error`);
    expect(message?.getAttribute('role'), id).toBe('alert');
    expect(message?.textContent, id).toMatch(/required|Select|empty/);
  }
}

describe('health create forms report field-level errors (PRC-L240)', () => {
  it('counselling session: every missing field is marked invalid', () => {
    render(<CreateCounsellingSessionForm studentOptionsJson={STUDENTS} staffOptionsJson={STAFF} />);
    fireEvent.submit(screen.getByTestId('counselling-session-form'));
    expectFieldErrors([
      'counselling-student-id',
      'counselling-counsellor-id',
      'counselling-session-date',
      'counselling-reason',
      'counselling-case-notes',
    ]);
    expect(screen.queryByTestId('counselling-session-error')).toBeNull();
    expect(actions.createCounsellingSessionAction).not.toHaveBeenCalled();
  });

  it('counselling session: a marked follow-up without a date flags the date field', () => {
    render(<CreateCounsellingSessionForm studentOptionsJson={STUDENTS} staffOptionsJson={STAFF} />);
    fireEvent.click(screen.getByLabelText('Follow-up required'));
    fireEvent.submit(screen.getByTestId('counselling-session-form'));
    expectFieldErrors(['counselling-follow-up-date']);
  });

  it('counselling session: an empty directory is reported on the student field', () => {
    render(<CreateCounsellingSessionForm studentOptionsJson="[]" staffOptionsJson={STAFF} />);
    fireEvent.submit(screen.getByTestId('counselling-session-form'));
    expect(document.getElementById('counselling-student-id-error')?.textContent).toMatch(
      /student directory is empty/i,
    );
  });

  it('nurse incident: student, school, time and category are marked invalid', () => {
    render(
      <CreateNurseIncidentForm studentOptionsJson={STUDENTS} institutionOptionsJson={SCHOOLS} />,
    );
    fireEvent.submit(screen.getByTestId('create-incident-form'));
    expectFieldErrors(['studentId', 'institutionId', 'incidentAt', 'category']);
    expect(actions.createNurseIncidentAction).not.toHaveBeenCalled();
  });

  it('vaccination: student, vaccine name and date are marked invalid', () => {
    render(<CreateVaccinationForm studentOptionsJson={STUDENTS} />);
    fireEvent.submit(screen.getByTestId('create-vaccination-form'));
    expectFieldErrors(['studentId', 'vaccineName', 'dateAdministered']);
    expect(actions.createVaccinationAction).not.toHaveBeenCalled();
  });
});
