/**
 * AIT-T10-001 / AIT-T10-006: GET /students/:id/id-card.pdf prints the national ID only for
 * roles allowed by mayViewNationalId (PRC-C010), and every export writes a read-audit row
 * before the PDF is sent.
 */
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { isPdfBuffer } from '@proctira/pdf-lite';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryStudentRepository } from '../in-memory-repository.js';
import { StudentService } from '../student-service.js';
import { InMemoryStudentBlobStore } from './blob-store.js';
import { registerStudents360Routes, type Students360AccessAuditEntry } from './routes.js';
import { Students360Service } from './service.js';
import { InMemoryStudents360Store } from './store.js';

const TENANT = randomUUID();
const NATIONAL_ID = '987654321012';

async function setup(sink?: (entry: Students360AccessAuditEntry) => Promise<void>) {
  const repo = new InMemoryStudentRepository();
  const student = await new StudentService(repo).create(TENANT, {
    firstName: 'Ada',
    lastName: 'Lovelace',
    dateOfBirth: '2008-12-10',
    gender: 'female',
    nationalId: NATIONAL_ID,
  });
  const service = new Students360Service({
    students: repo,
    store: new InMemoryStudents360Store(),
    blobs: new InMemoryStudentBlobStore(),
  });
  const app = Fastify();
  app.decorateRequest('tenantId', '');
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (request) => {
    const role = String(request.headers['x-role'] ?? 'registrar');
    (request as unknown as { tenantId: string }).tenantId = TENANT;
    (request as unknown as { user: { sub: string; roles: string[] } }).user = {
      sub: `actor-${role}`,
      roles: [role],
    };
  });
  await registerStudents360Routes(app, { service, accessAuditSink: sink ?? null });
  await app.ready();
  return { app, studentId: student.id };
}

let app: FastifyInstance | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function card(role: string, studentId: string) {
  const res = await app!.inject({
    method: 'GET',
    url: `/students/${studentId}/id-card.pdf`,
    headers: { 'x-role': role },
  });
  return { status: res.statusCode, pdf: Buffer.from(res.rawPayload) };
}

describe('id-card PDF national ID (AIT-T10-001)', () => {
  it('prints the national ID for registrar and admin', async () => {
    const s = await setup();
    app = s.app;
    for (const role of ['registrar', 'admin']) {
      const { status, pdf } = await card(role, s.studentId);
      expect(status).toBe(200);
      expect(isPdfBuffer(pdf)).toBe(true);
      expect(pdf.toString('latin1')).toContain(NATIONAL_ID);
    }
  });

  it('omits the national ID for roles the rule denies', async () => {
    const s = await setup();
    app = s.app;
    for (const role of ['teacher', 'nurse', 'staff']) {
      const { status, pdf } = await card(role, s.studentId);
      expect(status).toBe(200);
      expect(isPdfBuffer(pdf)).toBe(true);
      expect(pdf.toString('latin1')).not.toContain(NATIONAL_ID);
    }
  });
});

describe('id-card PDF export audit (AIT-T10-006)', () => {
  it('writes one read-audit row per export', async () => {
    const entries: Students360AccessAuditEntry[] = [];
    const s = await setup(async (e) => {
      entries.push(e);
    });
    app = s.app;
    await card('registrar', s.studentId);
    await card('teacher', s.studentId);
    expect(entries).toEqual([
      {
        tenantId: TENANT,
        action: 'id_card.export',
        entityType: 'student',
        entityId: s.studentId,
        actorId: 'actor-registrar',
        operation: 'CREATE',
        metadata: { read: true, export: 'id-card.pdf', nationalIdIncluded: true },
      },
      expect.objectContaining({
        actorId: 'actor-teacher',
        metadata: { read: true, export: 'id-card.pdf', nationalIdIncluded: false },
      }),
    ]);
  });

  it('sends no PDF when the audit write fails', async () => {
    const s = await setup(async () => {
      throw new Error('audit store down');
    });
    app = s.app;
    const res = await app.inject({ method: 'GET', url: `/students/${s.studentId}/id-card.pdf` });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ code: 'AUDIT_UNAVAILABLE' });
    expect(res.body).not.toContain(NATIONAL_ID);
  });
});
