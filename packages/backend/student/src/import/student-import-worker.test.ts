/**
 * PRT-T09-5: a queued import that fails for a reason a retry cannot change is
 * acked (its progress already reads `failed`); infrastructure errors still
 * reject the delivery so the broker retries it.
 */
import { ConflictError } from '@proctira/common';
import type { QueueAdapter, QueueMessage } from '@proctira/queue-abstraction';
import { STUDENT_IMPORT_JOB_TYPE } from '@proctira/queue-abstraction';
import { describe, expect, it, vi } from 'vitest';

import { ImportRollbackError } from './import-service.js';
import { createStudentImportWorker, isPermanentImportFailure } from './student-import-worker.js';

type Handler = (message: QueueMessage) => Promise<void>;

async function startWith(processQueuedImport: () => Promise<unknown>): Promise<Handler> {
  let handler: Handler | undefined;
  const queue = {
    isConnected: () => true,
    connect: vi.fn(),
    disconnect: vi.fn(),
    consume: vi.fn(async (_options: unknown, fn: Handler) => {
      handler = fn;
    }),
  } as unknown as QueueAdapter;
  const worker = createStudentImportWorker({ queue, processor: { processQueuedImport } });
  await worker.start();
  if (!handler) throw new Error('worker did not subscribe');
  return handler;
}

const message = {
  id: 'm-1',
  type: STUDENT_IMPORT_JOB_TYPE,
  payload: {
    jobId: '7b0c0c4e-1b52-4d7e-9a43-6f8f5c2b1e01',
    tenantId: '55555555-5555-4555-8555-555555555555',
    fileBase64: Buffer.from('first_name,last_name,date_of_birth\n').toString('base64'),
    options: { duplicateResolution: 'skip' },
  },
} as unknown as QueueMessage;

describe('student import worker failure handling (PRT-T09-5)', () => {
  it('acks a domain rejection instead of retrying it', async () => {
    const handler = await startWith(async () => {
      throw new ConflictError('Student with this admission number already exists');
    });
    await expect(handler(message)).resolves.toBeUndefined();
  });

  it('rethrows an infrastructure error so the broker retries', async () => {
    const handler = await startWith(async () => {
      throw new Error('Connection terminated unexpectedly');
    });
    await expect(handler(message)).rejects.toThrow('Connection terminated unexpectedly');
  });

  it('classifies failures', () => {
    expect(isPermanentImportFailure(new ConflictError('x'))).toBe(true);
    expect(isPermanentImportFailure(new ImportRollbackError(new Error('x'), ['y']))).toBe(true);
    expect(isPermanentImportFailure(new Error('timeout'))).toBe(false);
  });
});
