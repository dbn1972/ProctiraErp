import type { AnyMachine } from '../model.js';

import { admissionsMachines } from './admissions.js';
import { approvalMachines } from './approvals.js';
import { examMachines } from './exams.js';
import { hostelMachines } from './hostel.js';
import { libraryMachines } from './library.js';

/** Every workflow machine, in brief order: admissions, leave/approvals, exams, library, hostel. */
export const ALL_MACHINES: readonly AnyMachine[] = [
  ...admissionsMachines,
  ...approvalMachines,
  ...examMachines,
  ...libraryMachines,
  ...hostelMachines,
];

/** Machines selected by AITEST_T04_MACHINES (comma list of ids), default all. */
export function selectedMachines(env: NodeJS.ProcessEnv = process.env): readonly AnyMachine[] {
  const want = (env.AITEST_T04_MACHINES ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (want.length === 0) return ALL_MACHINES;
  const unknown = want.filter((id) => !ALL_MACHINES.some((m) => m.id === id));
  if (unknown.length > 0) throw new Error(`unknown machines: ${unknown.join(', ')}`);
  return ALL_MACHINES.filter((m) => want.includes(m.id));
}
