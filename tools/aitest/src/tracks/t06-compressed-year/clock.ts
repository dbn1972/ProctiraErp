/**
 * Harness side of the t06 controllable clock. `set()` writes the clock file
 * the gateway's preload (clock-preload.mjs) polls, waits for the preload's
 * ack with the same sequence number, and then checks the gateway's own clock
 * through a probe (GET /health echoes `timestamp` from `new Date()`).
 * The harness keeps a mirror of the simulated "now" so tokens are minted
 * with an `iat` the gateway accepts (its JWT clock is simulated too).
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export interface ClockDoc {
  now: string;
  seq: number;
}

export interface ClockAck {
  seq: number | null;
  now: string;
  pid: number;
}

export class SimClock {
  /** Starts from the real time so a stale ack of an earlier run never matches. */
  private seq = Date.now();
  private offsetMs = 0;

  constructor(
    readonly file: string,
    private readonly probe: () => Promise<string | undefined>,
    private readonly o: { timeoutMs?: number; toleranceMs?: number } = {},
  ) {}

  /** Simulated now (real time + offset), mirroring the gateway's clock. */
  now(): Date {
    return new Date(Date.now() + this.offsetMs);
  }

  nowSec(): number {
    return Math.floor(this.now().getTime() / 1000);
  }

  async set(at: Date | string): Promise<{ gatewayNow: string; driftMs: number }> {
    const target = typeof at === 'string' ? new Date(at) : at;
    if (Number.isNaN(target.getTime())) throw new Error(`invalid clock target ${String(at)}`);
    this.seq += 1;
    const doc: ClockDoc = { now: target.toISOString(), seq: this.seq };
    writeFileSync(`${this.file}.tmp`, JSON.stringify(doc));
    renameSync(`${this.file}.tmp`, this.file);
    this.offsetMs = target.getTime() - Date.now();
    const timeoutMs = this.o.timeoutMs ?? 10_000;
    const started = Date.now();
    for (;;) {
      const ack = readAck(this.file);
      if (ack?.seq === this.seq && ack.now === doc.now) break;
      if (Date.now() - started > timeoutMs) {
        throw new Error(`gateway did not acknowledge clock seq ${this.seq} (${doc.now})`);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    // The ack proves the file was applied; the probe proves the serving thread
    // uses it (retried briefly: the preload re-reads at most every 200 ms).
    let gatewayNow = '';
    let driftMs = Number.NaN;
    for (;;) {
      gatewayNow = (await this.probe()) ?? '';
      driftMs = Math.abs(Date.parse(gatewayNow) - this.now().getTime());
      if (gatewayNow && driftMs <= (this.o.toleranceMs ?? 5_000)) return { gatewayNow, driftMs };
      if (Date.now() - started > timeoutMs) {
        throw new Error(`gateway clock ${gatewayNow || '?'} does not follow ${doc.now}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Back to real time (offset 0) and the files removed. */
  async reset(): Promise<void> {
    await this.set(new Date(Date.now()));
    this.offsetMs = 0;
  }

  removeFiles(): void {
    for (const f of [this.file, `${this.file}.ack`, `${this.file}.tmp`]) rmSync(f, { force: true });
  }
}

export function readAck(file: string): ClockAck | undefined {
  const ack = `${file}.ack`;
  if (!existsSync(ack)) return undefined;
  try {
    return JSON.parse(readFileSync(ack, 'utf8')) as ClockAck;
  } catch {
    return undefined;
  }
}
