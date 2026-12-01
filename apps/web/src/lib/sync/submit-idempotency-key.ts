'use client';
/**
 * PRC-L251 (topic 20, Option A): one `Idempotency-Key` per logical create.
 *
 * - Re-submitting the same payload (double click, retry after a lost response)
 *   reuses the key, so the gateway Redis idempotency replays the first response
 *   instead of creating a second row.
 * - A changed payload is a new create and gets a new key (the gateway would
 *   otherwise reject the reused key with 422 IDEMPOTENCY_KEY_REUSED).
 * - `rotate()` after a success, so the next create on the same form is new.
 */
import { useRef } from 'react';
import { generateIdempotencyKey } from './idempotencyKey';

export interface SubmitKeyTracker {
  keyFor(payload: unknown): string;
  rotate(): void;
}

export function createSubmitKeyTracker(
  generate: () => string = generateIdempotencyKey,
): SubmitKeyTracker {
  let last: { fingerprint: string; key: string } | null = null;
  return {
    keyFor(payload) {
      const fingerprint = JSON.stringify(payload);
      if (!last || last.fingerprint !== fingerprint) {
        last = { fingerprint, key: generate() };
      }
      return last.key;
    },
    rotate() {
      last = null;
    },
  };
}

export function useSubmitIdempotencyKey(): SubmitKeyTracker {
  const ref = useRef<SubmitKeyTracker | null>(null);
  if (!ref.current) ref.current = createSubmitKeyTracker();
  return ref.current;
}
