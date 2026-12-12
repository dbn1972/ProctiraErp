/**
 * AIT-T08-004: a broker outage must not spend outbox attempts. Rows committed
 * while the queue is unreachable stay pending and are delivered once it is
 * back, without an operator redrive.
 */
import { describe, expect, it, vi } from 'vitest';
import type { QueueAdapter } from '../../types';
import { InMemoryOutboxStore } from '../in-memory-outbox-store';
import { OutboxRelay } from '../relay';

function flakyQueue() {
  const state = { connected: false };
  const dispatch = vi.fn(async () => {
    if (!state.connected) {
      throw new Error('RabbitMQAdapter is not connected. Call connect() first.');
    }
  });
  const queue = {
    dispatch,
    publish: vi.fn(),
    isConnected: () => state.connected,
    connect: vi.fn(async () => undefined),
  } as unknown as QueueAdapter;
  return { state, dispatch, queue };
}

async function enqueueRows(store: InMemoryOutboxStore, count: number): Promise<void> {
  for (let i = 0; i < count; i += 1) {
    await store.enqueue({
      id: `00000000-0000-4000-8000-00000000000${i}`,
      tenantId: 'tenant-a',
      aggregateType: 'exam_document',
      aggregateId: `job-${i}`,
      eventType: 'exam.document.generate',
      payload: {},
    });
  }
}

describe('OutboxRelay during a broker outage (AIT-T08-004)', () => {
  it('does not claim rows or spend attempts while the queue is disconnected', async () => {
    const store = new InMemoryOutboxStore();
    await enqueueRows(store, 3);
    const { state, dispatch, queue } = flakyQueue();
    const relay = new OutboxRelay({ store, queue, maxAttempts: 2, retryBackoffMs: 0 });

    // A long outage: many more ticks than maxAttempts.
    for (let i = 0; i < 10; i += 1) {
      expect(await relay.tick()).toBe(0);
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(await store.listFailed()).toEqual([]);
    const pending = await store.listPending();
    expect(pending).toHaveLength(3);
    expect(pending.every((row) => row.attempts === 0)).toBe(true);
    expect(queue.connect).toHaveBeenCalled();

    // Broker back: every row is delivered without a redrive.
    state.connected = true;
    expect(await relay.tick()).toBe(3);
    expect(await store.listFailed()).toEqual([]);
    expect(await store.listPending()).toEqual([]);
  });

  it('reschedules, never parks, a row whose delivery failed because the broker dropped mid-batch', async () => {
    const store = new InMemoryOutboxStore();
    await enqueueRows(store, 1);
    const { state, queue } = flakyQueue();
    state.connected = true;
    // The connection drops during the publish of an already-claimed row whose
    // attempts budget is spent by this claim.
    (queue.dispatch as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      state.connected = false;
      throw new Error('Connection closed');
    });
    const relay = new OutboxRelay({ store, queue, maxAttempts: 1, retryBackoffMs: 0 });

    expect(await relay.tick()).toBe(0);
    expect(await store.listFailed()).toEqual([]);
    expect(await store.listPending()).toHaveLength(1);

    state.connected = true;
    expect(await relay.tick()).toBe(1);
    expect(await store.listPending()).toEqual([]);
  });

  it('still parks a row that fails maxAttempts times on a connected broker', async () => {
    const store = new InMemoryOutboxStore();
    await enqueueRows(store, 1);
    const { state, dispatch, queue } = flakyQueue();
    state.connected = true;
    dispatch.mockRejectedValue(new Error('PRECONDITION_FAILED'));
    const relay = new OutboxRelay({ store, queue, maxAttempts: 2, retryBackoffMs: 0 });

    await relay.tick();
    await relay.tick();
    const failed = await store.listFailed();
    expect(failed).toHaveLength(1);
    expect(failed[0]!.attempts).toBe(2);
  });
});
