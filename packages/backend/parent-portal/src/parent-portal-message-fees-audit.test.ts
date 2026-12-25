/**
 * PRC-M533 (owner decision 2026-11-21, topic 5 extended to parent-portal) — the residual
 * mutations: message threads, messages, and the fees-ledger payment/void branch.
 *
 * - createThread / addMessage append their audit row on the SAME pg client (one
 *   BEGIN…COMMIT) as the thread / message insert; a failing audit append rolls that
 *   transaction back (ROLLBACK, no COMMIT). The message body never reaches the audit row.
 * - With the shared fees ledger, payInvoice / voidInvoice hand FeesService a same-transaction
 *   audit hook (recordPayment `appendAuditInTxn`, voidInvoice `audit`), so the parent-portal
 *   row is written on the settlement / invoice-lock transaction client.
 *
 * Failing-first: on origin/main 5d891bf2 createThread/createMessage take no audit factory,
 * the message insert and thread bump run in separate transactions, and the fees branch
 * passes no audit hook, so every assertion below on audit rows fails.
 */
import { describe, expect, it, vi } from 'vitest';
import { PgParentPortalRepository } from './pg-parent-portal-repository.js';
import {
  ParentPortalService,
  type FeesLedgerPort,
  type ParentPortalAuditActor,
} from './parent-portal-service.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const PARENT_USER = '00000000-0000-4000-8000-000000000021';
const STUDENT_ID = '00000000-0000-4000-8000-000000000099';
const HOUSEHOLD_ID = '00000000-0000-4000-8000-000000000101';
const ACTOR: ParentPortalAuditActor = {
  userId: PARENT_USER,
  userName: 'Guardian One',
  ipAddress: '127.0.0.1',
};
const SECRET_BODY = 'please call me about the custody hearing';

type QueryCall = { sql: string; values: unknown[]; client: unknown };

function createFakePool(options: { failAudit?: boolean } = {}) {
  const calls: QueryCall[] = [];
  const now = new Date();
  const threads = new Map<string, Record<string, unknown>>();
  const pool = {
    connect: vi.fn(async () => {
      const client = {
        query: vi.fn(async (sql: string, values: unknown[] = []) => {
          calls.push({ sql, values, client });
          const text = sql.trim();
          if (/^(BEGIN|COMMIT|ROLLBACK)\b/.test(text) || /^SELECT set_config/.test(text)) {
            return { rows: [] };
          }
          if (/FROM audit_chain_lock_head\(/.test(sql)) {
            return { rows: [{ head_seq: 0, head_hash: null }] };
          }
          if (/FROM audit_chain_append\(/.test(sql)) {
            if (options.failAudit) throw new Error('forced audit failure');
            return { rows: [{ chain_seq: 1, prev_hash: null }] };
          }
          if (/INSERT INTO parent_message_threads/.test(sql)) {
            const row = {
              id: values[0],
              tenant_id: values[1],
              student_id: values[2],
              subject: values[3],
              created_by: values[4],
              status: values[5],
              created_at: now,
              updated_at: now,
            };
            threads.set(String(values[0]), row);
            return { rows: [row] };
          }
          if (/SELECT \* FROM parent_message_threads WHERE id/.test(sql)) {
            const row = threads.get(String(values[0]));
            return { rows: row ? [row] : [] };
          }
          if (/INSERT INTO parent_messages/.test(sql)) {
            return {
              rows: [
                {
                  id: values[0],
                  thread_id: values[1],
                  tenant_id: values[2],
                  sender_user_id: values[3],
                  sender_role: values[4],
                  body: values[5],
                  created_at: now,
                },
              ],
            };
          }
          return { rows: [] };
        }),
        release: vi.fn(),
      };
      return client;
    }),
    query: vi.fn(async () => ({ rows: [] })),
  };
  return { pool, calls };
}

function newRepo(pool: unknown): PgParentPortalRepository {
  const repo = new PgParentPortalRepository(pool as never);
  const repoAny = repo as unknown as Record<string, unknown>;
  repoAny.ensureSchema = async () => {};
  repoAny.findActiveLink = async (tenantId: string, parentUserId: string, studentId: string) => ({
    id: 'link-1',
    tenantId,
    parentUserId,
    studentId,
    relationship: 'guardian',
    status: 'active',
    isPrimary: true,
    canConsentMedical: true,
    canViewFees: true,
    householdId: HOUSEHOLD_ID,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  repoAny.listActiveCustodyHouseholdIdsForStudent = async () => [HOUSEHOLD_ID];
  repoAny.listActiveHouseholdIdsForParent = async () => [HOUSEHOLD_ID];
  repoAny.listActiveCustodyRestrictions = async () => [];
  return repo;
}

const auditCalls = (calls: QueryCall[]) =>
  calls.filter((c) => /FROM audit_chain_append\(/.test(c.sql));
const callsOn = (calls: QueryCall[], client: unknown) => calls.filter((c) => c.client === client);

/** audit_chain_append(tenant, id, entity_type, entity_id, operation, user_id, …, after, meta). */
function auditFields(call: QueryCall) {
  return {
    tenantId: call.values[0],
    entityType: call.values[2],
    entityId: call.values[3],
    operation: call.values[4],
    userId: call.values[5],
    afterValues: JSON.parse(String(call.values[10] ?? 'null')) as Record<string, unknown> | null,
    metadata: JSON.parse(String(call.values[11] ?? '{}')) as Record<string, unknown>,
  };
}

describe('PRC-M533 parent-portal message audit (same transaction)', () => {
  it('createThread audits the thread and the first message on their insert transactions', async () => {
    const { pool, calls } = createFakePool();
    const service = new ParentPortalService(newRepo(pool));
    const { thread, message } = await service.createThread(
      TENANT,
      PARENT_USER,
      { studentId: STUDENT_ID, subject: 'Bus timing', body: SECRET_BODY },
      ACTOR,
    );

    const audits = auditCalls(calls);
    expect(audits.map((c) => auditFields(c).metadata.regulated)).toEqual([
      'parent-portal.thread_create',
      'parent-portal.message_create',
    ]);
    const threadInsert = calls.find((c) => /INSERT INTO parent_message_threads/.test(c.sql))!;
    const messageInsert = calls.find((c) => /INSERT INTO parent_messages/.test(c.sql))!;
    expect(audits[0]!.client).toBe(threadInsert.client);
    expect(audits[1]!.client).toBe(messageInsert.client);
    // Message insert, thread bump and audit row share one BEGIN…COMMIT.
    const messageTxn = callsOn(calls, messageInsert.client).map((c) => c.sql.trim().split(/\s/)[0]);
    expect(messageTxn[0]).toBe('BEGIN');
    expect(messageTxn.at(-1)).toBe('COMMIT');
    expect(
      callsOn(calls, messageInsert.client).some((c) => /UPDATE parent_message_threads/.test(c.sql)),
    ).toBe(true);

    expect(auditFields(audits[0]!)).toMatchObject({
      tenantId: TENANT,
      entityType: 'parent-portal',
      entityId: thread.id,
      operation: 'CREATE',
      userId: PARENT_USER,
    });
    expect(auditFields(audits[1]!)).toMatchObject({
      entityId: message.id,
      operation: 'CREATE',
      afterValues: { threadId: thread.id, senderUserId: PARENT_USER, senderRole: 'parent' },
    });
    for (const call of audits) {
      expect(JSON.stringify(call.values)).not.toContain(SECRET_BODY);
      expect(JSON.stringify(call.values)).not.toContain('Bus timing');
    }
  });

  it('addMessage audits the reply on the message insert transaction', async () => {
    const { pool, calls } = createFakePool();
    const service = new ParentPortalService(newRepo(pool));
    const { thread } = await service.createThread(TENANT, PARENT_USER, {
      studentId: STUDENT_ID,
      subject: 'Bus timing',
      body: 'first',
    });
    calls.length = 0;
    const reply = await service.addMessage(
      TENANT,
      PARENT_USER,
      thread.id,
      SECRET_BODY,
      'parent',
      ACTOR,
    );
    const audits = auditCalls(calls);
    expect(audits).toHaveLength(1);
    const messageInsert = calls.find((c) => /INSERT INTO parent_messages/.test(c.sql))!;
    expect(audits[0]!.client).toBe(messageInsert.client);
    expect(auditFields(audits[0]!)).toMatchObject({
      entityId: reply.id,
      metadata: { regulated: 'parent-portal.message_create', atomic: true },
    });
    expect(JSON.stringify(audits[0]!.values)).not.toContain(SECRET_BODY);
  });

  it('a failing audit append rolls the message transaction back', async () => {
    const { pool, calls } = createFakePool({ failAudit: true });
    const service = new ParentPortalService(newRepo(pool));
    await expect(
      service.createThread(
        TENANT,
        PARENT_USER,
        { studentId: STUDENT_ID, subject: 'Bus timing', body: SECRET_BODY },
        ACTOR,
      ),
    ).rejects.toThrow(/forced audit failure/);
    const threadInsert = calls.find((c) => /INSERT INTO parent_message_threads/.test(c.sql))!;
    const txn = callsOn(calls, threadInsert.client).map((c) => c.sql.trim().split(/\s/)[0]);
    expect(txn).toContain('ROLLBACK');
    expect(txn).not.toContain('COMMIT');
    // The first message is never inserted once the thread transaction failed.
    expect(calls.some((c) => /INSERT INTO parent_messages/.test(c.sql))).toBe(false);
  });
});

describe('PRC-M533 parent-portal fees-ledger branch audit (same transaction)', () => {
  function feesLedger() {
    const txClient = {
      query: vi.fn(async (sql: string) => {
        if (/FROM audit_chain_lock_head\(/.test(sql))
          return { rows: [{ head_seq: 0, head_hash: null }] };
        return { rows: [{ chain_seq: 1, prev_hash: null }] };
      }),
    };
    const fees = {
      getInvoice: vi.fn(async () => ({ studentId: STUDENT_ID })),
      recordPayment: vi.fn(async (_tenantId, _actorId, input, options) => {
        const settled = {
          invoice: { id: input.invoiceId, status: 'paid' },
          payment: { id: 'pay-1', invoiceId: input.invoiceId, amountCents: 5000, method: 'upi' },
          receipt: { id: 'rcpt-1' },
        };
        await options?.appendAuditInTxn?.(txClient as never, settled);
        return settled;
      }),
      voidInvoice: vi.fn(async (_tenantId, invoiceId, options) => {
        await options?.audit?.(
          { transactionClient: () => txClient as never },
          { entityId: invoiceId, invoiceId, beforeStatus: 'open', afterStatus: 'void' },
        );
        return { id: invoiceId, status: 'void' };
      }),
    } as unknown as FeesLedgerPort;
    return { fees, txClient };
  }

  const appendsOn = (client: { query: ReturnType<typeof vi.fn> }) =>
    client.query.mock.calls.filter(([sql]) => /FROM audit_chain_append\(/.test(String(sql)));

  it('payInvoice passes a settlement-transaction audit hook to the fees ledger', async () => {
    const { pool } = createFakePool();
    const { fees, txClient } = feesLedger();
    const service = new ParentPortalService(newRepo(pool), undefined, fees);
    await service.payInvoice(TENANT, PARENT_USER, 'inv-1', { method: 'upi' }, ACTOR);
    const appends = appendsOn(txClient);
    expect(appends).toHaveLength(1);
    const values = appends[0]![1] as unknown[];
    expect(values[0]).toBe(TENANT);
    expect(values[3]).toBe('pay-1');
    expect(values[5]).toBe(PARENT_USER);
    expect(JSON.parse(String(values[11]))).toMatchObject({
      regulated: 'parent-portal.payment_record',
      atomic: true,
    });
    expect(JSON.parse(String(values[10]))).toMatchObject({
      status: 'paid',
      invoiceId: 'inv-1',
      amountCents: 5000,
      ledger: 'fees',
    });
  });

  it('voidInvoice passes an invoice-lock transaction audit sink to the fees ledger', async () => {
    const { pool } = createFakePool();
    const { fees, txClient } = feesLedger();
    const service = new ParentPortalService(newRepo(pool), undefined, fees);
    await service.voidInvoice(TENANT, 'inv-2', {
      actorId: 'staff-1',
      reason: 'duplicate',
      auditActor: { userId: 'staff-1', userName: 'Staff One', ipAddress: '127.0.0.1' },
    });
    const appends = appendsOn(txClient);
    expect(appends).toHaveLength(1);
    const values = appends[0]![1] as unknown[];
    expect(values[3]).toBe('inv-2');
    expect(values[4]).toBe('UPDATE');
    expect(values[5]).toBe('staff-1');
    expect(JSON.parse(String(values[9]))).toEqual({ status: 'open' });
    expect(JSON.parse(String(values[11]))).toMatchObject({
      regulated: 'parent-portal.invoice_void',
    });
  });

  it('without an audit actor the fees branch passes no audit hook', async () => {
    const { pool } = createFakePool();
    const { fees, txClient } = feesLedger();
    const service = new ParentPortalService(newRepo(pool), undefined, fees);
    await service.payInvoice(TENANT, PARENT_USER, 'inv-3', { method: 'upi' });
    expect(appendsOn(txClient)).toHaveLength(0);
  });
});
