/**
 * PRC-M310: quiet-hours window arithmetic (pure).
 *
 * `startTime`/`endTime` are HH:MM wall-clock times in the tenant's timezone. A window with
 * start > end runs overnight (22:00 → 07:00) and belongs to the day it starts on, so `days`
 * (0 = Sunday … 6 = Saturday) names the evening the window opens. start === end is an empty
 * window.
 */
import type { QuietHours } from './prefs-store.js';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function parseHm(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** Weekday (0 = Sunday) and minute of day of `at` in `timeZone`. */
export function localClock(at: Date, timeZone: string): { weekday: number; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  return { weekday: WEEKDAYS.indexOf(get('weekday')), minutes: hour * 60 + Number(get('minute')) };
}

/**
 * Milliseconds from `at` until the quiet-hours window that contains `at` ends, or 0 when
 * `at` is outside every window (or quiet hours are disabled / malformed).
 */
export function msUntilQuietHoursEnd(at: Date, quiet: QuietHours, timeZone: string): number {
  if (!quiet.enabled) return 0;
  const start = parseHm(quiet.startTime);
  const end = parseHm(quiet.endTime);
  if (start === null || end === null || start === end) return 0;
  const { weekday, minutes } = localClock(at, timeZone);
  const days = new Set(quiet.days);
  let remaining = 0;
  if (start < end) {
    if (days.has(weekday) && minutes >= start && minutes < end) remaining = end - minutes;
  } else if (minutes >= start && days.has(weekday)) {
    remaining = 24 * 60 - minutes + end;
  } else if (minutes < end && days.has((weekday + 6) % 7)) {
    remaining = end - minutes;
  }
  if (remaining === 0) return 0;
  const intoMinuteMs = at.getUTCSeconds() * 1000 + at.getUTCMilliseconds();
  return Math.max(1, remaining * 60_000 - intoMinuteMs);
}
