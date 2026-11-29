import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readAck, SimClock } from './clock.js';

const PRELOAD = join(__dirname, 'clock-preload.mjs');

/**
 * A child Node process with the preload that prints `Date.now()`,
 * `new Date().toISOString()`, `Date()` and instanceof checks whenever it
 * receives a line on stdin.
 */
function child(clockFile: string | undefined) {
  const script = `
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', () => {
      const d = new Date();
      class Sub extends Date {}
      process.stdout.write(JSON.stringify({
        now: Date.now(), iso: d.toISOString(), str: Date(), inst: d instanceof Date,
        sub: new Sub() instanceof Date && new Sub().getTime() > 0, fixed: new Date('2020-01-02T03:04:05Z').toISOString(),
        parse: Date.parse('2028-02-29T00:00:00Z'), name: Date.name,
      }) + '\\n');
    });`;
  const env: NodeJS.ProcessEnv = { ...process.env, AITEST_CLOCK_POLL_MS: '20' };
  if (clockFile) env['AITEST_CLOCK_FILE'] = clockFile;
  else delete env['AITEST_CLOCK_FILE'];
  const p = spawn(process.execPath, ['--import', PRELOAD, '-e', script], {
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let buf = '';
  const waiters: Array<(v: Record<string, unknown>) => void> = [];
  p.stdout!.setEncoding('utf8');
  p.stdout!.on('data', (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      waiters.shift()?.(JSON.parse(line) as Record<string, unknown>);
    }
  });
  return {
    p,
    ask(): Promise<Record<string, unknown>> {
      return new Promise((resolve) => {
        waiters.push(resolve);
        p.stdin!.write('x\n');
      });
    },
  };
}

const procs: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const p of procs.splice(0)) p.kill();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp() {
  const d = mkdtempSync(join(tmpdir(), 'aitest-t06-clock-'));
  dirs.push(d);
  return d;
}

describe('clock-preload.mjs', () => {
  it('moves Date to the clock file and keeps ticking from there', async () => {
    const dir = tmp();
    const file = join(dir, 'clock.json');
    writeFileSync(file, JSON.stringify({ now: '2028-02-29T18:45:00.000Z', seq: 7 }));
    const c = child(file);
    procs.push(c.p);
    const a = await c.ask();
    const target = Date.parse('2028-02-29T18:45:00.000Z');
    expect(Math.abs((a['now'] as number) - target)).toBeLessThan(2_000);
    expect(String(a['iso']).slice(0, 13)).toBe('2028-02-29T18');
    expect(String(a['str'])).toMatch(/Feb 29 2028|Mar 01 2028/);
    expect(a['inst']).toBe(true);
    expect(a['sub']).toBe(true);
    expect(a['fixed']).toBe('2020-01-02T03:04:05.000Z');
    expect(a['parse']).toBe(Date.parse('2028-02-29T00:00:00Z'));
    expect(a['name']).toBe('Date');
    expect(readAck(file)).toMatchObject({ seq: 7, now: '2028-02-29T18:45:00.000Z' });
    await new Promise((r) => setTimeout(r, 120));
    const b = await c.ask();
    expect((b['now'] as number) - (a['now'] as number)).toBeGreaterThanOrEqual(100);
  });

  it('follows a rewritten file (forward and backward) and acknowledges each sequence', async () => {
    const dir = tmp();
    const file = join(dir, 'clock.json');
    writeFileSync(file, JSON.stringify({ now: '2027-04-01T00:00:00.000Z', seq: 1 }));
    const c = child(file);
    procs.push(c.p);
    await c.ask();
    for (const [seq, now] of [
      [2, '2027-10-10T05:30:00.000Z'],
      [3, '2027-03-31T18:30:00.000Z'],
    ] as const) {
      writeFileSync(file, JSON.stringify({ now, seq }));
      const started = Date.now();
      while (readAck(file)?.seq !== seq && Date.now() - started < 3_000) {
        await new Promise((r) => setTimeout(r, 10));
      }
      const r = await c.ask();
      expect(Math.abs((r['now'] as number) - Date.parse(now))).toBeLessThan(1_500);
    }
  });

  it('does nothing without AITEST_CLOCK_FILE', async () => {
    const c = child(undefined);
    procs.push(c.p);
    const a = await c.ask();
    expect(Math.abs((a['now'] as number) - Date.now())).toBeLessThan(2_000);
  });

  it('keeps the last offset when the file is missing or invalid', async () => {
    const dir = tmp();
    const file = join(dir, 'clock.json');
    writeFileSync(file, JSON.stringify({ now: '2030-01-01T00:00:00.000Z', seq: 1 }));
    const c = child(file);
    procs.push(c.p);
    await c.ask();
    writeFileSync(file, '{ not json');
    await new Promise((r) => setTimeout(r, 80));
    const a = await c.ask();
    expect(String(a['iso']).slice(0, 4)).toBe('2030');
    rmSync(file);
    await new Promise((r) => setTimeout(r, 80));
    const b = await c.ask();
    expect(String(b['iso']).slice(0, 4)).toBe('2030');
  });
});

describe('SimClock', () => {
  it('writes the file, waits for the matching ack and checks the probe', async () => {
    const dir = tmp();
    const file = join(dir, 'clock.json');
    const c = child(file);
    procs.push(c.p);
    const clock = new SimClock(file, async () => String((await c.ask())['iso']));
    const r = await clock.set('2027-04-01T00:15:00+05:30');
    expect(r.driftMs).toBeLessThan(1_500);
    expect(clock.now().toISOString().slice(0, 16)).toBe('2027-03-31T18:45');
    expect(clock.nowSec()).toBe(Math.floor(clock.now().getTime() / 1000));
    clock.removeFiles();
  });

  it('fails when the gateway never acknowledges', async () => {
    const dir = tmp();
    const clock = new SimClock(join(dir, 'clock.json'), async () => undefined, { timeoutMs: 200 });
    await expect(clock.set('2027-04-01T00:00:00Z')).rejects.toThrow(/did not acknowledge/);
    await expect(clock.set('not a date')).rejects.toThrow(/invalid clock target/);
  });

  it('fails when the probe does not follow', async () => {
    const dir = tmp();
    const file = join(dir, 'clock.json');
    const c = child(file);
    procs.push(c.p);
    const clock = new SimClock(file, async () => '1999-01-01T00:00:00.000Z', { timeoutMs: 400 });
    await expect(clock.set('2027-04-01T00:00:00Z')).rejects.toThrow(/does not follow/);
  });
});
