import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ createStorageAdapter: vi.fn() }));
vi.mock('@proctira/storage', () => ({ createStorageAdapter: storage.createStorageAdapter }));

import {
  assertAllowedUpload,
  buildLmsStorageKey,
  contentMatchesMime,
  getLmsFile,
  LMS_UPLOAD_BODY_LIMIT_BYTES,
  putLmsFile,
  resetLmsStorageAdapterForTests,
} from './lms-file-store.js';

const pdf = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(32, 0x20)]);
const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 0)]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]);

describe('LMS upload content sniffing (PRC-M099)', () => {
  it('accepts content whose magic bytes match the declared type', () => {
    expect(() => assertAllowedUpload('application/pdf', pdf.length, pdf)).not.toThrow();
    expect(contentMatchesMime('image/png', png)).toBe(true);
    expect(contentMatchesMime('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(contentMatchesMime('text/plain', Buffer.from('hello world\n'))).toBe(true);
    expect(
      contentMatchesMime(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]),
      ),
    ).toBe(true);
  });

  it('rejects an executable declared as PDF or text', () => {
    expect(() => assertAllowedUpload('application/pdf', exe.length, exe)).toThrow(
      /does not match application\/pdf/,
    );
    expect(contentMatchesMime('text/plain', exe)).toBe(false);
    expect(contentMatchesMime('image/png', pdf)).toBe(false);
  });

  it('keeps the 5 MB cap and fits a 5 MB base64 body under the route limit', () => {
    const fiveMb = 5 * 1024 * 1024;
    expect(() => assertAllowedUpload('application/pdf', fiveMb + 1, pdf)).toThrow(/5 MB/);
    expect(Math.ceil(fiveMb / 3) * 4 + 1024).toBeLessThan(LMS_UPLOAD_BODY_LIMIT_BYTES);
  });
});

// PRC-M303: in a deployed environment a storage failure is an error, never a
// silent fallback to ephemeral local disk (os.tmpdir()).
describe('LMS file store fail-closed when deployed (PRC-M303)', () => {
  const TENANT = '11111111-1111-4111-8111-111111111111';
  const ENV_KEYS = [
    'NODE_ENV',
    'APP_ENV',
    'DEPLOY_ENV',
    'S3_BUCKET',
    'S3_ENDPOINT',
    'LMS_FILE_ROOT',
  ];
  let saved: Record<string, string | undefined>;
  const bytes = Buffer.from('%PDF-1.7 lms');

  function tmpFallbackPath(fileId: string) {
    return join(tmpdir(), 'proctira-lms-files', buildLmsStorageKey(TENANT, fileId, 'a.pdf'));
  }

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of ENV_KEYS) delete process.env[k];
    storage.createStorageAdapter.mockReset();
    resetLmsStorageAdapterForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    resetLmsStorageAdapterForTests();
  });

  it('rejects when the configured storage adapter fails to initialise', async () => {
    process.env.NODE_ENV = 'production';
    process.env.S3_BUCKET = 'proctira-prod';
    storage.createStorageAdapter.mockImplementation(() => {
      throw new Error('S3 init failed: bad region');
    });
    const fileId = randomUUID();
    const error = await putLmsFile(TENANT, fileId, 'a.pdf', bytes).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toMatchObject({ code: 'STORAGE_UNAVAILABLE', statusCode: 503 });
    // The reply body never carries the adapter's own error text.
    expect(JSON.stringify((error as { toJSON: () => unknown }).toJSON())).not.toContain('region');
    expect(existsSync(tmpFallbackPath(fileId))).toBe(false);
  });

  it('rejects an adapter write failure without writing to local disk', async () => {
    process.env.APP_ENV = 'staging';
    process.env.NODE_ENV = 'development';
    process.env.S3_BUCKET = 'proctira-staging';
    storage.createStorageAdapter.mockReturnValue({
      upload: vi.fn().mockRejectedValue(new Error('503 SlowDown')),
      download: vi.fn(),
    });
    const fileId = randomUUID();
    await expect(putLmsFile(TENANT, fileId, 'a.pdf', bytes)).rejects.toThrow('503 SlowDown');
    expect(existsSync(tmpFallbackPath(fileId))).toBe(false);
  });

  it('refuses the os.tmpdir() default when no bucket and no LMS_FILE_ROOT are set', async () => {
    process.env.NODE_ENV = 'production';
    const fileId = randomUUID();
    await expect(putLmsFile(TENANT, fileId, 'a.pdf', bytes)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
      statusCode: 503,
    });
    await expect(
      getLmsFile(buildLmsStorageKey(TENANT, fileId, 'a.pdf'), TENANT),
    ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
    expect(existsSync(tmpFallbackPath(fileId))).toBe(false);
  });

  it('uses an explicit LMS_FILE_ROOT volume when deployed without a bucket', async () => {
    process.env.NODE_ENV = 'production';
    const root = mkdtempSync(join(tmpdir(), 'lms-volume-'));
    process.env.LMS_FILE_ROOT = root;
    try {
      const fileId = randomUUID();
      const stored = await putLmsFile(TENANT, fileId, 'a.pdf', bytes);
      expect(readFileSync(join(root, stored.storageKey))).toEqual(bytes);
      expect(await getLmsFile(stored.storageKey, TENANT)).toEqual(bytes);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('dev/test keeps the local fallback, also when the adapter fails to initialise', async () => {
    process.env.NODE_ENV = 'test';
    process.env.S3_BUCKET = 'local-dev';
    storage.createStorageAdapter.mockImplementation(() => {
      throw new Error('no MinIO running');
    });
    const fileId = randomUUID();
    const stored = await putLmsFile(TENANT, fileId, 'a.pdf', bytes);
    try {
      expect(readFileSync(tmpFallbackPath(fileId))).toEqual(bytes);
      expect(await getLmsFile(stored.storageKey, TENANT)).toEqual(bytes);
    } finally {
      rmSync(join(tmpdir(), 'proctira-lms-files', 'tenants', TENANT, 'lms', fileId), {
        recursive: true,
        force: true,
      });
    }
  });
});
