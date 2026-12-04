/**
 * Hostel allocate/vacate, gate passes, hostel leave and visitors.
 *
 * Sources: packages/backend/hostel/src/hostel-ops.ts:5 GATE_PASS_TRANSITIONS;
 * hostel-service.ts createAssignment (bed must be available; one active bed per
 * student, uq_hostel_assignments_active_*), decideLeave (pending only),
 * updateVisitorStatus (expected → checked_in/denied, checked_in → checked_out);
 * manual "Hostel" (assign a bed; approve, reject, mark out, mark in; visitors).
 */
import type { Principal } from '../../../foundation/index.js';
import { isoDay, listOf, mustId, S, uid, type WfEnv } from '../env.js';
import type { Machine } from '../model.js';

import { findInPages } from './approvals.js';

const WARDEN = 'hostel_admin';

let shared: { hostelId: string; blockId: string } | undefined;

async function hostel(env: WfEnv) {
  if (shared) return shared;
  const api = env.client(WARDEN);
  const hostelId = mustId(
    await api.post('/api/v1/hostel', { name: `aitest t04 ${uid()}`, code: `T4${uid()}` }),
    'hostel',
  );
  const blockId = mustId(
    await api.post('/api/v1/hostel/blocks', { hostelId, name: 'Block T4' }),
    'block',
  );
  shared = { hostelId, blockId };
  return shared;
}

async function newBed(env: WfEnv, roomId: string) {
  return mustId(
    await env.client(WARDEN).post('/api/v1/hostel/beds', { roomId, bedLabel: `B${uid()}` }),
    'bed',
  );
}

let residentPool: string[] | undefined;
let residentCursor = 0;

/** A seeded S student who has never held a bed on this stack (one active bed per student). */
async function freshResident(env: WfEnv): Promise<string> {
  residentPool ??= (
    await env.q<{ id: string }>(
      `SELECT s.id::text AS id FROM students s
        WHERE s.tenant_id = $1 AND s.deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM hostel_assignments h WHERE h.tenant_id = s.tenant_id AND h.student_id = s.id)
        ORDER BY random() LIMIT 3000`,
      [S],
    )
  ).map((r) => r.id);
  const id = residentPool[residentCursor++];
  if (!id) throw new Error('resident pool exhausted');
  return id;
}

async function anyStudent(env: WfEnv): Promise<string> {
  const [row] = await env.q<{ id: string }>(
    `SELECT student_id::text AS id FROM enrollments
      WHERE tenant_id = $1 AND status = 'ENROLLED' ORDER BY random() LIMIT 1`,
    [S],
  );
  return row!.id;
}

// ─── Bed allocation ─────────────────────────────────────────────────────────

interface BedEntity {
  roomId: string;
  bedId: string;
  holder?: string;
}

interface BedRow {
  id: string;
  isAvailable?: boolean;
  is_available?: boolean;
}

async function assignmentsInRoom(env: WfEnv, roomId: string) {
  const r = await env.client(WARDEN).get('/api/v1/hostel/beds', { query: { roomId } });
  return listOf<BedRow>(r).filter((b) => (b.isAvailable ?? b.is_available) === false).length;
}

const assign = (env: WfEnv, as: Principal, studentId: string, bedId: string) =>
  env.api.as(as).post('/api/v1/hostel/assignments', {
    studentId,
    bedId,
    startDate: isoDay(1),
  });

const BED_SRC =
  'code hostel-service.ts createAssignment (bed must be available; uq_hostel_assignments_active_{bed,student}); manual Hostel > Assign a student to a bed';

export const bedMachine: Machine<BedEntity, WfEnv> = {
  id: 'hostel-bed',
  family: 'hostel',
  module: 'hostel',
  title: 'Hostel bed allocation (vacate has no API)',
  states: ['free', 'occupied'],
  initial: 'free',
  // Not hostel_beds: second-bed creates its target bed inside the fire.
  tables: ['hostel_assignments'],
  untested: [
    {
      name: 'vacate',
      reason:
        'no vacate / end-assignment route in the gateway (only GET/POST /hostel/assignments): an allocated bed can never be freed through the API',
      prcMatch: 'PRC-M277',
    },
  ],
  async create(env) {
    const { blockId } = await hostel(env);
    const roomId = mustId(
      await env.client(WARDEN).post('/api/v1/hostel/rooms', {
        blockId,
        roomNumber: `R${uid()}`,
        capacity: 20,
      }),
      'room',
    );
    return { roomId, bedId: await newBed(env, roomId) };
  },
  async read(env, e) {
    const r = await env.client(WARDEN).get('/api/v1/hostel/beds', { query: { roomId: e.roomId } });
    const bed = listOf<BedRow>(r).find((b) => b.id === e.bedId);
    if (!bed) return 'missing';
    return (bed.isAvailable ?? bed.is_available) === false ? 'occupied' : 'free';
  },
  transitions: [
    {
      name: 'allocate',
      from: ['free'],
      to: 'occupied',
      role: WARDEN,
      deniedRole: 'student',
      source: BED_SRC,
      fire: async (env, e, as) => {
        const studentId = await freshResident(env);
        const r = await assign(env, as, studentId, e.bedId);
        if (r.status === 201) e.holder = studentId;
        return r;
      },
    },
    {
      // The bed's holder asks for a second bed: one active bed per student.
      // From a free bed there is no holder, so a new student takes a new bed.
      name: 'second-bed',
      from: ['free'],
      to: 'free',
      role: WARDEN,
      source: BED_SRC,
      observe: (env, e) => assignmentsInRoom(env, e.roomId).then(String),
      fire: async (env, e, as) => {
        const bedId = await newBed(env, e.roomId);
        return assign(env, as, e.holder ?? (await freshResident(env)), bedId);
      },
    },
  ],
};

// ─── Gate pass ───────────────────────────────────────────────────────────────

interface PassEntity {
  hostelId: string;
  passId: string;
}

const GATE_SRC = 'code hostel-ops.ts:5 GATE_PASS_TRANSITIONS; manual Hostel > Gate passes';
const gate =
  (path: string, body?: Record<string, string>) => (env: WfEnv, e: PassEntity, as: Principal) =>
    env.api.as(as).post(`/api/v1/hostel/gate-passes/${e.passId}/${path}`, body ?? {});

export const gatePassMachine: Machine<PassEntity, WfEnv> = {
  id: 'gate-pass',
  family: 'hostel',
  module: 'hostel',
  title: 'Hostel gate pass: approve/reject → out → in',
  states: ['pending', 'approved', 'rejected', 'out', 'in'],
  initial: 'pending',
  tables: ['gate_passes'],
  async create(env) {
    const { hostelId } = await hostel(env);
    const d = env.nextDay();
    const passId = mustId(
      await env.client(WARDEN).post('/api/v1/hostel/gate-passes', {
        hostelId,
        studentId: await anyStudent(env),
        requestedBy: 'resident',
        reason: 'aitest t04',
        expectedOutAt: `${isoDay(d)}T09:00:00+05:30`,
        expectedInAt: `${isoDay(d)}T18:00:00+05:30`,
      }),
      'gate pass',
    );
    return { hostelId, passId };
  },
  async read(env, e) {
    const r = await env
      .client(WARDEN)
      .get('/api/v1/hostel/gate-passes', { query: { hostelId: e.hostelId } });
    return (
      listOf<{ id: string; status: string }>(r).find((g) => g.id === e.passId)?.status ?? 'missing'
    );
  },
  transitions: [
    {
      name: 'approve',
      from: ['pending'],
      to: 'approved',
      role: WARDEN,
      deniedRole: 'student',
      source: GATE_SRC,
      fire: gate('approve'),
    },
    {
      name: 'reject',
      from: ['pending'],
      to: 'rejected',
      role: WARDEN,
      deniedRole: 'student',
      source: GATE_SRC,
      fire: gate('reject'),
    },
    {
      name: 'mark-out',
      from: ['approved'],
      to: 'out',
      role: WARDEN,
      source: GATE_SRC,
      fire: gate('out'),
    },
    {
      name: 'mark-in',
      from: ['out'],
      to: 'in',
      role: WARDEN,
      source: GATE_SRC,
      fire: gate('in'),
    },
    {
      // The generic route goes through the same guard as the named ones.
      name: 'transition-out',
      from: ['approved'],
      to: 'out',
      role: WARDEN,
      source: `${GATE_SRC} (POST /gate-passes/:id/transition)`,
      fire: gate('transition', { status: 'out' }),
    },
  ],
};

// ─── Hostel leave ────────────────────────────────────────────────────────────

interface HostelLeaveEntity {
  leaveId: string;
}

const HLEAVE_SRC = 'code hostel-service.ts decideLeave (pending only, PRC-L116)';

export const hostelLeaveMachine: Machine<HostelLeaveEntity, WfEnv> = {
  id: 'hostel-leave',
  family: 'hostel',
  module: 'hostel',
  title: 'Hostel leave request: approve or reject',
  states: ['pending', 'approved', 'rejected'],
  initial: 'pending',
  tables: ['hostel_leaves'],
  async create(env) {
    const { hostelId } = await hostel(env);
    const d = env.nextDay();
    const leaveId = mustId(
      await env.client(WARDEN).post('/api/v1/hostel/leaves', {
        studentId: await anyStudent(env),
        hostelId,
        startDate: isoDay(d),
        endDate: isoDay(d + 2),
        reason: 'aitest t04',
      }),
      'hostel leave',
    );
    return { leaveId };
  },
  read: async (env, e) =>
    (
      await findInPages<{ id: string; status: string }>(
        env,
        WARDEN,
        '/api/v1/hostel/leaves',
        e.leaveId,
      )
    )?.status ?? 'missing',
  transitions: [
    {
      name: 'approve',
      from: ['pending'],
      to: 'approved',
      role: WARDEN,
      deniedRole: 'student',
      source: HLEAVE_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/hostel/leaves/${e.leaveId}/decide`, { status: 'approved' }),
    },
    {
      name: 'reject',
      from: ['pending'],
      to: 'rejected',
      role: WARDEN,
      deniedRole: 'student',
      source: HLEAVE_SRC,
      fire: (env, e, as) =>
        env.api.as(as).post(`/api/v1/hostel/leaves/${e.leaveId}/decide`, { status: 'rejected' }),
    },
  ],
};

// ─── Visitor ─────────────────────────────────────────────────────────────────

interface VisitorEntity {
  visitorId: string;
}

const VISITOR_SRC =
  'code hostel-service.ts updateVisitorStatus; manual Hostel > Register a visitor';
const visitor = (status: string) => (env: WfEnv, e: VisitorEntity, as: Principal) =>
  env.api.as(as).post(`/api/v1/hostel/visitors/${e.visitorId}/status`, { status });

export const visitorMachine: Machine<VisitorEntity, WfEnv> = {
  id: 'hostel-visitor',
  family: 'hostel',
  module: 'hostel',
  title: 'Hostel visitor: check in or deny, then check out',
  states: ['expected', 'checked_in', 'checked_out', 'denied'],
  initial: 'expected',
  tables: ['hostel_visitors'],
  async create(env) {
    const { hostelId } = await hostel(env);
    const visitorId = mustId(
      await env.client(WARDEN).post('/api/v1/hostel/visitors', {
        hostelId,
        visitorName: `Aitest Visitor ${uid()}`,
        studentId: await anyStudent(env),
        visitDate: isoDay(env.nextDay()),
      }),
      'visitor',
    );
    return { visitorId };
  },
  read: async (env, e) =>
    (
      await findInPages<{ id: string; status: string }>(
        env,
        WARDEN,
        '/api/v1/hostel/visitors',
        e.visitorId,
      )
    )?.status ?? 'missing',
  transitions: [
    {
      name: 'check-in',
      from: ['expected'],
      to: 'checked_in',
      role: WARDEN,
      deniedRole: 'student',
      source: VISITOR_SRC,
      fire: visitor('checked_in'),
    },
    {
      name: 'deny',
      from: ['expected'],
      to: 'denied',
      role: WARDEN,
      source: VISITOR_SRC,
      fire: visitor('denied'),
    },
    {
      name: 'check-out',
      from: ['checked_in'],
      to: 'checked_out',
      role: WARDEN,
      deniedRole: 'student',
      source: VISITOR_SRC,
      fire: visitor('checked_out'),
    },
  ],
};

export const hostelMachines = [bedMachine, gatePassMachine, hostelLeaveMachine, visitorMachine];
