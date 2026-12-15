/**
 * PRC-M355: scholarship document storage fails closed in a deployed
 * environment (no silent fallback to local/tmp disk, also on S3 init failure),
 * and each application has a document count cap and an optional lower
 * per-document byte cap. Malware scanning: document-malware-scan.test.ts.
 */
import { Buffer } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const storage = vi.hoisted(() => ({ createStorageAdapter: vi.fn() }));
vi.mock('@proctira/storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@proctira/storage')>()),
  createStorageAdapter: storage.createStorageAdapter,
}));

import type { ScholarshipActor } from './document-access.js';
import {
  createScholarshipDocumentBlobStore,
  InMemoryScholarshipDocumentBlobStore,
  LocalDiskScholarshipDocumentBlobStore,
  StorageAdapterScholarshipDocumentBlobStore,
  UnavailableScholarshipDocumentBlobStore,
} from './document-blob-store.js';
import { PLACEHOLDER_PDF } from './document-bytes.js';
import {
  DEFAULT_MAX_DOCS_PER_APPLICATION,
  ScholarshipDocumentService,
  scholarshipDocumentLimits,
} from './document-service.js';
import { InMemoryScholarshipDocumentStore } from './document-store.js';
import type { ScholarshipApplicationEntity } from './scholarship-repository.js';
import type { ScholarshipService } from './scholarship-service.js';

const TENANT = '00000000-0000-4000-8000-0000000000a1';
const APP = '00000000-0000-4000-8000-00000000aa01';
const ENV_KEYS = [
  'NODE_ENV',
  'APP_ENV',
  'DEPLOY_ENV',
  'S3_BUCKET',
  'S3_ENDPOINT',
  'SCHOLARSHIP_DOCUMENT_DIR',
  'SCHOLARSHIP_MAX_DOCS_PER_APPLICATION',
  'SCHOLARSHIP_MAX_DOC_BYTES',
];

const actor: ScholarshipActor = {
  userId: 'parent-1',
  userName: 'Parent',
  roles: ['parent'],
  studentId: null,
  linkedStudentIds: [],
  ipAddress: '127.0.0.1',
};

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  storage.createStorageAdapter.mockReset();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe('createScholarshipDocumentBlobStore fails closed when deployed (PRC-M355)', () => {
  it('S3 init failure gives a store that refuses with 503, not local disk', async () => {
    process.env.NODE_ENV = 'production';
    process.env.S3_BUCKET = 'proctira-prod';
    storage.createStorageAdapter.mockImplementation(() => {
      throw new Error('S3 init failed: bad region');
    });
    const store = createScholarshipDocumentBlobStore();
    expect(store).toBeInstanceOf(UnavailableScholarshipDocumentBlobStore);
    const error = await store.put('k', Buffer.from('x'), 'application/pdf', TENANT).then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toMatchObject({ code: 'STORAGE_UNAVAILABLE', statusCode: 503 });
    expect(JSON.stringify((error as { toJSON: () => unknown }).toJSON())).not.toContain('region');
    await expect(store.get('k', TENANT)).rejects.toMatchObject({ statusCode: 503 });
  });

  it('no bucket and no SCHOLARSHIP_DOCUMENT_DIR refuses instead of using os.tmpdir()', async () => {
    process.env.NODE_ENV = 'development';
    process.env.APP_ENV = 'staging';
    const store = createScholarshipDocumentBlobStore();
    expect(store).toBeInstanceOf(UnavailableScholarshipDocumentBlobStore);
    await expect(store.delete('k', TENANT)).rejects.toMatchObject({
      code: 'STORAGE_UNAVAILABLE',
    });
  });

  it('uses the configured adapter, or an explicit SCHOLARSHIP_DOCUMENT_DIR volume', () => {
    process.env.NODE_ENV = 'production';
    process.env.S3_BUCKET = 'proctira-prod';
    storage.createStorageAdapter.mockReturnValue({});
    expect(createScholarshipDocumentBlobStore()).toBeInstanceOf(
      StorageAdapterScholarshipDocumentBlobStore,
    );
    delete process.env.S3_BUCKET;
    process.env.SCHOLARSHIP_DOCUMENT_DIR = '/var/lib/proctira/scholarship-documents';
    expect(createScholarshipDocumentBlobStore()).toBeInstanceOf(
      LocalDiskScholarshipDocumentBlobStore,
    );
  });

  it('dev/test keeps the local-disk fallback, also on adapter init failure', () => {
    process.env.NODE_ENV = 'test';
    expect(createScholarshipDocumentBlobStore()).toBeInstanceOf(
      LocalDiskScholarshipDocumentBlobStore,
    );
    process.env.S3_BUCKET = 'local-dev';
    storage.createStorageAdapter.mockImplementation(() => {
      throw new Error('no MinIO running');
    });
    expect(createScholarshipDocumentBlobStore()).toBeInstanceOf(
      LocalDiskScholarshipDocumentBlobStore,
    );
  });
});

describe('per-application document caps (PRC-M355)', () => {
  function service() {
    const documents = new InMemoryScholarshipDocumentStore();
    const blobs = new InMemoryScholarshipDocumentBlobStore();
    const svc = new ScholarshipDocumentService({
      documents,
      blobs,
      scholarshipService: {} as ScholarshipService,
    });
    const upload = (bytes: Buffer = Buffer.from(PLACEHOLDER_PDF)) =>
      svc.upload({
        tenantId: TENANT,
        application: { id: APP } as ScholarshipApplicationEntity,
        actor,
        documentType: 'marksheet',
        filename: 'marks.pdf',
        declaredMime: 'application/pdf',
        bytes,
      });
    return { svc, documents, upload };
  }

  it('defaults to 20 documents and the 10 MiB per-document limit', () => {
    expect(scholarshipDocumentLimits({})).toEqual({
      maxDocsPerApplication: DEFAULT_MAX_DOCS_PER_APPLICATION,
      maxDocBytes: 10 * 1024 * 1024,
    });
    expect(DEFAULT_MAX_DOCS_PER_APPLICATION).toBe(20);
    // Invalid values fall back; the byte cap can never exceed the hard limit.
    expect(
      scholarshipDocumentLimits({
        SCHOLARSHIP_MAX_DOCS_PER_APPLICATION: 'abc',
        SCHOLARSHIP_MAX_DOC_BYTES: String(50 * 1024 * 1024),
      }),
    ).toEqual({ maxDocsPerApplication: 20, maxDocBytes: 10 * 1024 * 1024 });
  });

  it('refuses the upload past the document count cap with 409', async () => {
    process.env.SCHOLARSHIP_MAX_DOCS_PER_APPLICATION = '2';
    const { svc, upload } = service();
    await upload();
    await upload();
    await expect(upload()).rejects.toMatchObject({
      code: 'DOCUMENT_LIMIT_REACHED',
      statusCode: 409,
    });
    expect(await svc.list(TENANT, APP)).toHaveLength(2);
  });

  it('a rejected document does not count toward the cap', async () => {
    process.env.SCHOLARSHIP_MAX_DOCS_PER_APPLICATION = '1';
    const { documents, upload } = service();
    const first = await upload();
    const row = documents.rows.get(first.id)!;
    documents.rows.set(first.id, { ...row, verificationStatus: 'REJECTED' });
    await expect(upload()).resolves.toMatchObject({ applicationId: APP });
  });

  it('refuses a document above a lowered byte cap with 413', async () => {
    const bytes = Buffer.concat([Buffer.from(PLACEHOLDER_PDF), Buffer.alloc(2048, 0x20)]);
    process.env.SCHOLARSHIP_MAX_DOC_BYTES = '1024';
    const { upload } = service();
    await expect(upload(bytes)).rejects.toMatchObject({
      code: 'DOCUMENT_TOO_LARGE',
      statusCode: 413,
    });
  });
});
