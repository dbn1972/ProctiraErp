/**
 * t06 controllable clock (Node preload, `node --import <abs>/clock-preload.mjs`).
 *
 * The backend has no clock abstraction, so the compressed-year suite loads
 * this module into the gateway. It replaces the global `Date` with a wrapper
 * whose "now" is `real now + offset`. The offset comes from the JSON file
 * named by AITEST_CLOCK_FILE: `{ "now": "<ISO instant>", "seq": <n> }`. When
 * the file changes, the offset becomes `now - real now` (the simulated clock
 * then keeps ticking in real time). After applying a document the preload
 * writes `<file>.ack` = `{ "seq", "now", "pid" }`, so the harness knows the
 * process has moved its clock. A missing or invalid file leaves the offset
 * unchanged. Without AITEST_CLOCK_FILE the module does nothing.
 *
 * Only the JavaScript clock moves: Postgres `now()` / `CURRENT_DATE`, Redis
 * TTLs, `performance.now()` and `process.hrtime` keep real time.
 */
import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';

const file = process.env.AITEST_CLOCK_FILE;
const POLL_MS = Number(process.env.AITEST_CLOCK_POLL_MS ?? 200);

if (file && !globalThis.__aitestClock) {
  const RealDate = Date;
  const realNow = RealDate.now.bind(RealDate);
  let offset = 0;
  let lastKey = '';
  let lastCheck = -Infinity;

  const apply = (force) => {
    const t = realNow();
    if (!force && t - lastCheck < POLL_MS) return;
    lastCheck = t;
    let st;
    try {
      st = statSync(file);
    } catch {
      return;
    }
    const key = `${st.mtimeMs}:${st.size}`;
    if (key === lastKey) return;
    let doc;
    try {
      doc = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      return; // partial write: retry on the next poll
    }
    lastKey = key;
    const target = typeof doc?.now === 'string' ? RealDate.parse(doc.now) : NaN;
    if (Number.isNaN(target)) return;
    offset = target - realNow();
    // Worker threads (for example pino transports) inherit the preload; only
    // the main thread, which serves requests, acknowledges.
    if (!isMainThread) return;
    try {
      const ack = `${file}.ack`;
      writeFileSync(
        `${ack}.tmp`,
        JSON.stringify({ seq: doc.seq ?? null, now: doc.now, pid: process.pid }),
      );
      renameSync(`${ack}.tmp`, ack);
    } catch {
      /* the ack is advisory */
    }
  };

  const now = () => {
    apply(false);
    return realNow() + offset;
  };

  function AitestDate(...args) {
    if (!new.target) return new RealDate(now()).toString();
    return Reflect.construct(RealDate, args.length === 0 ? [now()] : args, new.target);
  }
  Object.setPrototypeOf(AitestDate, RealDate);
  AitestDate.prototype = RealDate.prototype;
  AitestDate.now = now;
  AitestDate.parse = RealDate.parse;
  AitestDate.UTC = RealDate.UTC;
  Object.defineProperty(AitestDate, 'name', { value: 'Date' });

  globalThis.Date = AitestDate;
  globalThis.__aitestClock = {
    file,
    offset: () => offset,
    realNow,
    refresh: () => apply(true),
  };
  apply(true);
  setInterval(() => apply(true), POLL_MS).unref();
}
