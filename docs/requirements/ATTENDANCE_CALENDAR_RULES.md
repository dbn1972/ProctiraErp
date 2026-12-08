# Attendance, calendar and timezone rules

Owner decision: topic 12, Option A, approved 2026-10-27 (`docs/audits/remediation/OWNER_DECISIONS_2026-10-26.md` section 12). This page records the rules the code applies. Change the code and this page together.

## Attendance rate

Implemented once in `packages/shared/common/src/attendance-rate.ts` (TypeScript and SQL forms). Used by: the board rollup, the institution directory, the institution overview and the attendance percentage report (`GET /attendance/percentage`).

- Day level. A student-day counts once, however many marks (periods, subjects, classes) it has.
- Mark credit. PRESENT and LATE count as attended (1). EARLY_DEPARTURE counts 0.5 (present-partial, G-919). ABSENT and any other status count 0.
- EXCUSED is left out of the denominator. A day whose marks are all EXCUSED is not counted.
- A day's credit is the mean credit of its non-excused marks.
- Rate = sum of day credits ÷ counted days × 100, rounded to two decimals. There is no rate (null) when no day counts. Directory and overview cards round it to a whole percent.

Record counts in API responses (`totalRecords`, `presentCount`, ...) stay counts of marks. Only the percentage is day level.

## Tenant timezone and "today"

- The tenant's IANA timezone comes from the admin settings, then the tenant row (`apps/api-gateway/src/tenant-timezone.ts`). "Today" is the calendar date in that zone, never the database `CURRENT_DATE` or the server clock's UTC date.
- Dashboard attendance rates (board rollup, institution overview) cover the 30 calendar days ending on the tenant's today, inclusive. The institution directory shows today's rate.

## Back-dating window

- Tenant setting `backdatingWindowDays` (`GET`/`PUT /api/v1/attendance/settings`), stored in the `attendance.settings` document collection. `PUT` needs `{attendance: manage}` (admin, principal, attendance officer); teachers get 403.
- With a window of N days, a mark dated before (tenant today − N days) is refused with 422. N = 0 allows only today.
- Default: no window (`null`). Old dates inside the academic period are accepted, as before.

## Unconfigured institutions

- No stored attendance config: recording mode `class` (the `db/sql/231` column default) and no leave types. `GET /attendance/config/:institutionId` returns these with `configured: false`.
- No absence threshold: nothing is evaluated and no alert is sent. `GET /attendance/threshold-check` returns `configured: false`. There is no default threshold value.

## Student profile "on track"

- Tenant setting `onTrackAttendancePercent` (0-100, same `PUT /api/v1/attendance/settings`), default 90. The student profile's Attendance card reads "On track this term" at or above it.

## Bell schedules

- `dayPattern` is comma-separated ISO weekdays, 1 = Monday to 7 = Sunday, each at most once (for example `1,2,3,4,5,6` for a Saturday school). Default `1,2,3,4,5`. Anything else is refused with 400 (API) or a form error (web).
- A bell period's start and end are 24-hour `HH:MM`, and the end must be after the start (web action and API).
