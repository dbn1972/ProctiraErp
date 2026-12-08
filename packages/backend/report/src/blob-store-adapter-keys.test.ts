/**
 * E3C-N1 (UATENV-D43): report artifacts written through the real MinIO and S3
 * adapters must be readable back at the same key. The store used to namespace
 * the key on write and the adapter namespaced it again, so the object landed at
 * tenants/<tid>/tenants/<tid>/… while the read asked for tenants/<tid>/…: every
 * download on S3/MinIO was a 404.
 *
 * The adapters run unmodified; only their S3 client is replaced by an
 * in-memory bucket that records each command.
 */
import { Readable } from 'node:stream';
import { MinIOAdapter, S3Adapter, buildTenantKey } from '@proctira/storage';
import { describe, expect, it } from 'vitest';

import {
  ReportBlobReadError,
  createS3ReportBlobStore,
  type S3BlobStoreAdapter,
} from './blob-store.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

interface SentCommand {
  type: string;
  key: string;
}

class FakeBucket {
  readonly objects = new Map<string, Buffer>();
  readonly sent: SentCommand[] = [];
  failGetWith: unknown = null;

  readonly send = async (command: {
    constructor: { name: string };
    input: Record<string, unknown>;
  }) => {
    const type = command.constructor.name;
    const key = String(command.input.Key);
    this.sent.push({ type, key });
    if (type === 'PutObjectCommand') {
      this.objects.set(key, Buffer.from(command.input.Body as Buffer));
      return { ETag: '"etag"' };
    }
    if (type === 'GetObjectCommand') {
      if (this.failGetWith) throw this.failGetWith;
      const body = this.objects.get(key);
      if (!body) {
        throw Object.assign(new Error('The specified key does not exist.'), {
          name: 'NoSuchKey',
          $metadata: { httpStatusCode: 404 },
        });
      }
      return { Body: Readable.from([body]) };
    }
    throw new Error(`unexpected command ${type}`);
  };
}

function withBucket<T extends object>(adapter: T, bucket: FakeBucket): T {
  (adapter as unknown as { client: { send: FakeBucket['send'] } }).client = { send: bucket.send };
  return adapter;
}

const ADAPTERS: Array<[string, () => S3BlobStoreAdapter & { download: MinIOAdapter['download'] }]> =
  [
    [
      'MinIO',
      () =>
        new MinIOAdapter({
          bucket: 'reports',
          endpoint: 'http://127.0.0.1:9',
          accessKey: 'test',
          secretKey: 'test',
        }),
    ],
    ['S3', () => new S3Adapter({ bucket: 'reports', region: 'us-east-1' })],
  ];

describe.each(ADAPTERS)('E3C-N1: report blob keys through the %s adapter', (_name, make) => {
  function setup() {
    const bucket = new FakeBucket();
    const adapter = withBucket(make(), bucket);
    const store = createS3ReportBlobStore(adapter, { buildTenantKey });
    return { bucket, adapter, store };
  }

  it('writes the tenant namespace once and reads the same object back', async () => {
    const { bucket, store } = setup();
    const bytes = Buffer.from('name,class\nAsha,7-A\n');

    await store.put(`${TENANT_A}/reports/a1.csv`, bytes, 'text/csv; charset=utf-8');

    expect([...bucket.objects.keys()]).toEqual([`tenants/${TENANT_A}/reports/a1.csv`]);
    const read = await store.get(`${TENANT_A}/reports/a1.csv`);
    expect(read?.equals(bytes)).toBe(true);
    expect(bucket.sent.filter((c) => c.type === 'GetObjectCommand')).toEqual([
      { type: 'GetObjectCommand', key: `tenants/${TENANT_A}/reports/a1.csv` },
    ]);
  });

  it('still reads an artifact written before the fix at the doubled key, without moving it', async () => {
    const { bucket, store } = setup();
    const legacyKey = `tenants/${TENANT_A}/tenants/${TENANT_A}/reports/old.csv`;
    bucket.objects.set(legacyKey, Buffer.from('legacy'));

    const read = await store.get(`${TENANT_A}/reports/old.csv`);

    expect(read?.toString()).toBe('legacy');
    expect([...bucket.objects.keys()]).toEqual([legacyKey]);
    expect(bucket.sent.map((c) => c.type)).toEqual(['GetObjectCommand', 'GetObjectCommand']);
    expect(bucket.sent.map((c) => c.key)).toEqual([
      `tenants/${TENANT_A}/reports/old.csv`,
      legacyKey,
    ]);
  });

  it("defaults to the storage package's tenant key when no buildTenantKey is passed", async () => {
    const bucket = new FakeBucket();
    const store = createS3ReportBlobStore(withBucket(make(), bucket));
    const bytes = Buffer.from('default key builder');

    await store.put(`${TENANT_A}/reports/d1.csv`, bytes, 'text/csv');

    await expect(store.get(`${TENANT_A}/reports/d1.csv`)).resolves.toEqual(bytes);
    expect(bucket.sent.filter((c) => c.type === 'GetObjectCommand')).toEqual([
      { type: 'GetObjectCommand', key: `tenants/${TENANT_A}/reports/d1.csv` },
    ]);
  });

  it('warns when the legacy doubled key serves a read, and only then', async () => {
    const bucket = new FakeBucket();
    const warnings: Array<{ obj: Record<string, unknown>; msg?: string }> = [];
    const store = createS3ReportBlobStore(withBucket(make(), bucket), {
      buildTenantKey,
      log: { warn: (obj, msg) => warnings.push({ obj, msg }) },
    });
    bucket.objects.set(
      `tenants/${TENANT_A}/tenants/${TENANT_A}/reports/old.csv`,
      Buffer.from('legacy'),
    );
    await store.put(`${TENANT_A}/reports/new.csv`, Buffer.from('new'), 'text/csv');

    await store.get(`${TENANT_A}/reports/new.csv`);
    await store.get(`${TENANT_A}/reports/missing.csv`);
    expect(warnings).toEqual([]);

    await store.get(`${TENANT_A}/reports/old.csv`);
    expect(warnings).toEqual([
      {
        obj: { event: 'report_blob_legacy_key_read', tenantId: TENANT_A, key: 'reports/old.csv' },
        msg: expect.stringContaining('legacy doubled tenant key') as string,
      },
    ]);
  });

  it("never reads another tenant's object", async () => {
    const { bucket, adapter, store } = setup();
    await store.put(`${TENANT_A}/reports/a1.csv`, Buffer.from('tenant A only'), 'text/csv');
    bucket.sent.length = 0;

    // Same artifact name under tenant B resolves inside B's namespace only.
    await expect(store.get(`${TENANT_B}/reports/a1.csv`)).resolves.toBeNull();
    expect(bucket.sent.every((c) => c.key.startsWith(`tenants/${TENANT_B}/`))).toBe(true);

    // The adapter refuses A's key for a tenant-B caller before any request.
    bucket.sent.length = 0;
    await expect(adapter.download(`tenants/${TENANT_A}/reports/a1.csv`, TENANT_B)).rejects.toThrow(
      /not owned by tenant/,
    );
    expect(bucket.sent).toEqual([]);
  });

  it('does not fall back on a non-not-found fault (fails closed)', async () => {
    const { bucket, store } = setup();
    bucket.failGetWith = Object.assign(new Error('AccessDenied'), {
      name: 'AccessDenied',
      $metadata: { httpStatusCode: 403 },
    });

    await expect(store.get(`${TENANT_A}/reports/a1.csv`)).rejects.toBeInstanceOf(
      ReportBlobReadError,
    );
    expect(bucket.sent).toHaveLength(1);
  });
});
