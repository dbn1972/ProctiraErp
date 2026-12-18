/**
 * AIT-T12-011: the Mark attendance class list showed only the section name, so a school with
 * many grades listed a dozen classes called "A" or "B" and a teacher could not tell which one
 * was theirs. Each class is labelled with its grade ("Grade 8 · B"); a label that is still not
 * unique also names its academic period. The gateway's order is kept (the reports screen and
 * the e2e journeys pick classes in that order).
 */
import type { AcademicPeriod, ClassSection, Grade } from '@/lib/institutions/types';

export interface AttendanceClassOption {
  id: string;
  name: string;
}

export function attendanceClassOptions(
  classes: ReadonlyArray<Pick<ClassSection, 'id' | 'name' | 'gradeId' | 'academicPeriodId'>>,
  grades: ReadonlyArray<Pick<Grade, 'id' | 'name'>>,
  periods: ReadonlyArray<Pick<AcademicPeriod, 'id' | 'name'>>,
): AttendanceClassOption[] {
  const gradeById = new Map(grades.map((grade) => [grade.id, grade]));
  const periodName = new Map(periods.map((period) => [period.id, period.name]));
  const rows = classes.map((cls) => {
    const grade = gradeById.get(cls.gradeId);
    return { cls, label: grade ? `${grade.name} · ${cls.name}` : cls.name };
  });
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.label, (counts.get(row.label) ?? 0) + 1);
  return rows.map((row) => {
    const period = periodName.get(row.cls.academicPeriodId);
    const name =
      (counts.get(row.label) ?? 0) > 1 && period ? `${row.label} (${period})` : row.label;
    return { id: row.cls.id, name };
  });
}
