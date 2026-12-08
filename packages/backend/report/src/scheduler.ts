import type { ScheduleCadence } from './report-store.js';

export interface ScheduleTicker {
  tickDueSchedules(
    now: Date,
  ): Promise<{ due: number; completed: number; failed: number; delivered?: number }>;
}

export interface NextRunOptions {
  /**
   * PRC-L145 (topic 12): the tenant's IANA timezone. `hour` and the calendar days are the
   * school's local ones. Default 'UTC' (the behaviour before the option existed).
   */
  timeZone?: string;
  /**
   * PRC-L145: day of month a monthly schedule runs on (1-31), normally the local day it was
   * created. A month without that day runs on its last day, and the next month returns to
   * the anchor (31 Jan -> 28/29 Feb -> 31 Mar), so the schedule does not drift.
   */
  anchorDay?: number;
}

function localParts(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** Offset (ms) of `timeZone` from UTC at `instant`. */
function zoneOffsetMs(instant: Date, timeZone: string): number {
  const p = localParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The instant of local wall time (year, month 1-12, day, hour:00) in `timeZone`. */
function zonedInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  timeZone: string,
): Date {
  const wall = Date.UTC(year, month - 1, day, hour, 0, 0, 0);
  let instant = wall - zoneOffsetMs(new Date(wall), timeZone);
  // Re-check once across an offset change (DST); India has none, other zones may.
  const corrected = wall - zoneOffsetMs(new Date(instant), timeZone);
  if (corrected !== instant) instant = corrected;
  return new Date(instant);
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function computeNextRunAt(
  cadence: ScheduleCadence,
  from: Date,
  hour = 6,
  options: NextRunOptions = {},
): Date {
  const timeZone = options.timeZone ?? 'UTC';
  const safeHour = Math.min(23, Math.max(0, Math.trunc(hour)));
  const local = localParts(from, timeZone);
  if (cadence === 'monthly') {
    const anchor = Math.min(31, Math.max(1, Math.trunc(options.anchorDay ?? local.day)));
    const year = local.month === 12 ? local.year + 1 : local.year;
    const month = local.month === 12 ? 1 : local.month + 1;
    return zonedInstant(
      year,
      month,
      Math.min(anchor, daysInMonth(year, month)),
      safeHour,
      timeZone,
    );
  }
  const date = new Date(Date.UTC(local.year, local.month - 1, local.day));
  date.setUTCDate(date.getUTCDate() + (cadence === 'daily' ? 1 : 7));
  return zonedInstant(
    date.getUTCFullYear(),
    date.getUTCMonth() + 1,
    date.getUTCDate(),
    safeHour,
    timeZone,
  );
}

/** PRC-L145: local day of month of `instant` in `timeZone` (monthly anchor). */
export function localDayOfMonth(instant: Date, timeZone: string): number {
  return localParts(instant, timeZone).day;
}

export interface ReportSchedulerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface ReportSchedulerOptions {
  service: ScheduleTicker;
  intervalMs?: number;
  initialDelayMs?: number;
  logger?: ReportSchedulerLogger;
}

export interface ReportScheduler {
  start(): void;
  stop(): void;
  runOnce(
    now?: Date,
  ): Promise<{ due: number; completed: number; failed: number; delivered?: number }>;
  readonly running: boolean;
}

export const DEFAULT_REPORT_SCHEDULER_INTERVAL_MS = 60_000;

export function createReportScheduler(options: ReportSchedulerOptions): ReportScheduler {
  const intervalMs = Math.max(1000, options.intervalMs ?? DEFAULT_REPORT_SCHEDULER_INTERVAL_MS);
  const initialDelayMs = Math.max(0, options.initialDelayMs ?? intervalMs);
  let timer: NodeJS.Timeout | null = null;
  let inFlight = false;

  const runOnce = async (now = new Date()) => {
    if (inFlight) return { due: 0, completed: 0, failed: 0 };
    inFlight = true;
    try {
      const result = await options.service.tickDueSchedules(now);
      if (result.due > 0) {
        options.logger?.info(result, 'report scheduler tick');
      }
      return result;
    } finally {
      inFlight = false;
    }
  };

  const schedule = (delay: number) => {
    timer = setTimeout(() => {
      void runOnce()
        .catch((error) => {
          options.logger?.error(
            { error: error instanceof Error ? error.message : String(error) },
            'report scheduler tick failed',
          );
        })
        .finally(() => {
          if (timer) schedule(intervalMs);
        });
    }, delay);
    timer.unref?.();
  };

  return {
    start() {
      if (timer) return;
      schedule(initialDelayMs);
      options.logger?.info({ intervalMs, initialDelayMs }, 'report scheduler started');
    },
    stop() {
      if (!timer) return;
      clearTimeout(timer);
      timer = null;
    },
    runOnce,
    get running() {
      return timer !== null;
    },
  };
}
