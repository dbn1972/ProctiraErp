/**
 * E3C-N1 audit (same bug class as UATENV-D43): the LMS store passed an already
 * tenant-namespaced key to the storage adapter, which namespaces again, so
 * objects landed at tenants/<tid>/tenants/<tid>/lms/…. Downloads still worked
 * because the row keeps the adapter's returned key; the object path did not
 * match buildLmsStorageKey or the local-disk layout.
 *
 * The real MinIO/S3 adapters run here; only their S3 client is an in-memory
 * bucket.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bucket = vi.hoisted(() => {
  const objects = new Map<string, Buffer>();
  const send = async (command: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }) => {
    const key = String(command.input.Key);
    if (command.constructor.name === 'PutObjectCommand') {
      objects.set(key, Buffer.from(command.input.Body as Buffer));
      return { ETag: '"etag"' };
    }
    if (command.constructor.name === 'GetObjectCommand') {
      const body = objects.get(key);
      if (!body) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
      // Async-iterable body, as the SDK's stream is to streamToBuffer.
      return { Body: [body] };
    }
    throw new Error(`unexpected command ${command.constructor.name}`);
  };
  return { objects, send };
});

vi.mock('@proctira/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@proctira/storage')>();
  return {
    ...actual,
    createStorageAdapter: (config: Parameters<typeof actual.createStorageAdapter>[0]) => {
      const adapter = actual.createStorageAdapter(config);
      (adapter as unknown as { client: { send: typeof bucket.send } }).client = {
        send: bucket.send,
      };
      return adapter;
    },
  };
});

import {
  buildLmsStorageKey,
  getLmsFile,
  putLmsFile,
  resetLmsStorageAdapterForTests,
} from './lms-file-store.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const FILE_ID = '44444444-4444-4444-8444-444444444444';
const ENV_KEYS = ['S3_BUCKET', 'S3_ENDPOINT', 'S3_ACCESS_KEY', 'S3_SECRET_KEY'] as const;

describe.each([
  [
    'MinIO',
    { S3_BUCKET: 'lms', S3_ENDPOINT: 'http://127.0.0.1:9', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' },
  ],
  ['S3', { S3_BUCKET: 'lms' }],
])('E3C-N1: LMS object keys through the %s adapter', (_name, env) => {
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    Object.assign(process.env, env);
    bucket.objects.clear();
    resetLmsStorageAdapterForTests();
  });
  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetLmsStorageAdapterForTests();
  });

  it('stores the object under the tenant namespace once, at buildLmsStorageKey', async () => {
    const bytes = Buffer.from('%PDF-1.7 lms');
    const stored = await putLmsFile(TENANT, FILE_ID, 'a.pdf', bytes);

    expect(stored.storageKey).toBe(buildLmsStorageKey(TENANT, FILE_ID, 'a.pdf'));
    expect([...bucket.objects.keys()]).toEqual([`tenants/${TENANT}/lms/${FILE_ID}/a.pdf`]);
    expect(await getLmsFile(stored.storageKey, TENANT)).toEqual(bytes);
  });

  it('still reads a file stored before the fix under its recorded doubled key', async () => {
    const legacyKey = `tenants/${TENANT}/tenants/${TENANT}/lms/${FILE_ID}/a.pdf`;
    bucket.objects.set(legacyKey, Buffer.from('legacy'));

    expect((await getLmsFile(legacyKey, TENANT)).toString()).toBe('legacy');
  });

  it("refuses another tenant's stored key", async () => {
    const stored = await putLmsFile(TENANT, FILE_ID, 'a.pdf', Buffer.from('%PDF-1.7'));
    await expect(
      getLmsFile(stored.storageKey, '22222222-2222-4222-8222-222222222222'),
    ).rejects.toThrow(/not owned by tenant/);
  });
});
