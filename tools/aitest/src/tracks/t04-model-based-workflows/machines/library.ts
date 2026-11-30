/**
 * Library issue/return/renew and holds.
 *
 * Sources: packages/backend/library/src/library-service.ts checkout (no copies,
 * copy reserved for another patron), returnLoan ("Loan is already returned"),
 * renewLoan ("Cannot renew a returned loan"), placeHold/cancelHold, and the
 * return path that moves the next hold to ready (promoteHoldOrReleaseCopy);
 * manual "Library" (Circulation: return, renew +14 days; returning a copy
 * moves the next student in the hold queue forward).
 */
import { randomUUID } from 'node:crypto';

import type { Principal } from '../../../foundation/index.js';
import { listOf, mustId, uid, type WfEnv } from '../env.js';
import type { Machine } from '../model.js';

const LIB = 'librarian';

async function newItem(env: WfEnv): Promise<string> {
  return mustId(
    await env.client(LIB).post('/api/v1/library/items', {
      title: `aitest t04 ${uid()}`,
      copies: 1,
    }),
    'library item',
  );
}

/** Patron user ids are stored in a uuid column, so each synthetic patron is a new UUID. */
const patron = (_tag: string) => randomUUID();

interface LoanRow {
  id: string;
  status: string;
  dueAt?: string;
  returnedAt?: string | null;
}

async function loansOf(env: WfEnv, patronUserId: string): Promise<LoanRow[]> {
  const r = await env.client(LIB).get('/api/v1/library/loans', { query: { patronUserId } });
  return listOf<LoanRow>(r);
}

async function checkout(env: WfEnv, as: Principal, itemId: string, patronUserId: string) {
  return env.api.as(as).post('/api/v1/library/circulation/checkout', { itemId, patronUserId });
}

// ─── Loan ────────────────────────────────────────────────────────────────────

interface LoanEntity {
  itemId: string;
  patronUserId: string;
  loanId: string;
}

const LOAN_SRC =
  'code library-service.ts checkout/returnLoan/renewLoan; manual Library > Circulation';

export const loanMachine: Machine<LoanEntity, WfEnv> = {
  id: 'library-loan',
  family: 'library',
  module: 'library',
  title: 'Library loan of a single-copy item: return, renew, issue again',
  states: ['on_loan', 'returned'],
  initial: 'on_loan',
  tables: ['library_loans', 'library_copies', 'library_items'],
  async create(env) {
    const itemId = await newItem(env);
    const patronUserId = patron('loan');
    const loanId = mustId(await checkout(env, env.as(LIB), itemId, patronUserId), 'checkout');
    return { itemId, patronUserId, loanId };
  },
  async read(env, e) {
    const loan = (await loansOf(env, e.patronUserId)).find((l) => l.id === e.loanId);
    if (!loan) return 'missing';
    return loan.status === 'returned' || loan.returnedAt ? 'returned' : 'on_loan';
  },
  transitions: [
    {
      name: 'return',
      from: ['on_loan'],
      to: 'returned',
      role: LIB,
      deniedRole: 'student',
      source: LOAN_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post('/api/v1/library/circulation/return', { loanId: e.loanId }),
    },
    {
      name: 'renew',
      from: ['on_loan'],
      to: 'on_loan',
      role: LIB,
      deniedRole: 'student',
      source: LOAN_SRC,
      observe: async (env, e) =>
        String((await loansOf(env, e.patronUserId)).find((l) => l.id === e.loanId)?.dueAt ?? ''),
      fire: (env, e, as) =>
        env.api.as(as).post('/api/v1/library/circulation/renew', { loanId: e.loanId }),
    },
    {
      name: 'issue-again',
      from: ['returned'],
      to: 'on_loan',
      role: LIB,
      deniedRole: 'student',
      source: `${LOAN_SRC} (one copy: no second loan while it is out)`,
      fire: async (env, e, as) => {
        const r = await checkout(env, as, e.itemId, e.patronUserId);
        const id = (r.json as { id?: string } | undefined)?.id;
        if (r.status === 201 && id) e.loanId = id;
        return r;
      },
    },
  ],
};

// ─── Hold ────────────────────────────────────────────────────────────────────

interface HoldEntity {
  itemId: string;
  holdId: string;
  holder: string;
  /** Open loan on the copy (or the last returned one). */
  loanId: string;
  loanPatron: string;
}

interface HoldRow {
  id: string;
  status: string;
}

async function itemAvailable(env: WfEnv, itemId: string): Promise<number> {
  const r = await env.client(LIB).get(`/api/v1/library/items/${itemId}`);
  const j = r.json as { available?: number; item?: { available?: number } } | undefined;
  return Number(j?.available ?? j?.item?.available ?? -1);
}

const HOLD_SRC =
  'code library-service.ts placeHold/cancelHold, checkout ("Copy is reserved for another patron"), return promotes the next hold; manual Library';

async function copyBarcode(env: WfEnv, itemId: string): Promise<string> {
  const r = await env.client(LIB).get(`/api/v1/library/items/${itemId}`);
  const copy = (r.json as { copyList?: Array<{ barcode?: string }> } | undefined)?.copyList?.[0];
  if (!copy?.barcode) throw new Error(`item ${itemId}: no copy barcode in ${r.text.slice(0, 200)}`);
  return copy.barcode;
}

/**
 * The librarian scans the copy (manual Circulation: a title with no copy
 * available cannot be chosen, so a reserved copy is lent by barcode).
 */
const borrow = (who: 'holder' | 'other') => async (env: WfEnv, e: HoldEntity, as: Principal) => {
  const p = who === 'holder' ? e.holder : patron('other');
  const r = await env.api.as(as).post('/api/v1/library/circulation/checkout', {
    barcode: await copyBarcode(env, e.itemId),
    patronUserId: p,
  });
  const id = (r.json as { id?: string } | undefined)?.id;
  if (r.status === 201 && id) {
    e.loanId = id;
    e.loanPatron = p;
  }
  return r;
};

export const holdMachine: Machine<HoldEntity, WfEnv> = {
  id: 'library-hold',
  family: 'library',
  module: 'library',
  title: 'Library hold on a lent single-copy item (state = hold status × copy free/out)',
  states: ['queued', 'ready', 'fulfilled-out', 'fulfilled-free', 'cancelled-out', 'cancelled-free'],
  initial: 'queued',
  tables: ['library_holds', 'library_loans', 'library_copies', 'library_items'],
  async create(env) {
    const itemId = await newItem(env);
    const first = patron('first');
    const loanId = mustId(await checkout(env, env.as(LIB), itemId, first), 'first checkout');
    const holder = patron('holder');
    const holdId = mustId(
      await env.client(LIB).post('/api/v1/library/holds', { itemId, patronUserId: holder }),
      'hold',
    );
    return { itemId, holdId, holder, loanId, loanPatron: first };
  },
  async read(env, e) {
    const r = await env.client(LIB).get('/api/v1/library/holds', { query: { itemId: e.itemId } });
    const hold = listOf<HoldRow>(r).find((h) => h.id === e.holdId);
    if (!hold) return 'missing';
    if (hold.status === 'queued' || hold.status === 'ready') return hold.status;
    const free = (await itemAvailable(env, e.itemId)) > 0 ? 'free' : 'out';
    return `${hold.status}-${free}`;
  },
  transitions: [
    {
      name: 'return-copy',
      from: ['queued', 'fulfilled-out', 'cancelled-out'],
      to: { queued: 'ready', 'fulfilled-out': 'fulfilled-free', 'cancelled-out': 'cancelled-free' },
      role: LIB,
      deniedRole: 'student',
      source: HOLD_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post('/api/v1/library/circulation/return', { loanId: e.loanId }),
    },
    {
      name: 'cancel',
      from: ['queued', 'ready'],
      to: { queued: 'cancelled-out', ready: 'cancelled-free' },
      role: LIB,
      deniedRole: 'student',
      source: HOLD_SRC,
      fire: (env, e, as) => env.api.as(as).post(`/api/v1/library/holds/${e.holdId}/cancel`, {}),
    },
    {
      name: 'issue-to-holder',
      from: ['ready', 'fulfilled-free', 'cancelled-free'],
      to: {
        ready: 'fulfilled-out',
        'fulfilled-free': 'fulfilled-out',
        'cancelled-free': 'cancelled-out',
      },
      role: LIB,
      source: HOLD_SRC,
      fire: borrow('holder'),
    },
    {
      name: 'issue-to-other',
      from: ['fulfilled-free', 'cancelled-free'],
      to: { 'fulfilled-free': 'fulfilled-out', 'cancelled-free': 'cancelled-out' },
      role: LIB,
      deniedRole: 'student',
      source: `${HOLD_SRC} (a ready copy is reserved for the holder)`,
      fire: borrow('other'),
    },
  ],
};

export const libraryMachines = [loanMachine, holdMachine];
