/**
 * PRC-M190 (topic 14 + DR42): a circular addressed to roles reaches the real staff users of
 * those roles; custom roles are staff-only; guardian/student roles and foreign ids are
 * refused with 422 and leave the draft unclaimed.
 */
import { randomUUID } from 'node:crypto';
import { AppError } from '@proctira/common';
import { describe, expect, it } from 'vitest';
import {
  AUDIENCE_NOT_EXPANDABLE,
  AUDIENCE_TOO_LARGE,
  expandStaffRoleAudience,
  type StaffRecipientPort,
  type StaffRoleRef,
  type StaffUserRef,
} from './audience-expansion.js';
import { InMemoryCircularStore } from './circular-store.js';
import { CircularsService } from './circulars-service.js';

const TENANT = randomUUID();
const OTHER_TENANT = randomUUID();

const ROLES: StaffRoleRef[] = [
  { id: 'row-teacher', roleId: 'teacher', builtIn: true },
  { id: 'row-principal', roleId: 'principal', builtIn: true },
  { id: 'row-parent', roleId: 'parent', builtIn: true },
  { id: 'row-guardian', roleId: 'guardian', builtIn: true },
  { id: 'row-student', roleId: 'student', builtIn: true },
  { id: 'row-pta', roleId: 'pta', builtIn: false },
];

function port(users: StaffUserRef[], tenant = TENANT): StaffRecipientPort & { pages: number } {
  const state = {
    pages: 0,
    async listRoles(tenantId: string) {
      return tenantId === tenant ? ROLES : [];
    },
    async listActiveUsersWithRole(
      tenantId: string,
      roleRowId: string,
      page: number,
      pageSize: number,
    ) {
      state.pages += 1;
      const all = tenantId === tenant ? users.filter((u) => u.roleIds.includes(roleRowId)) : [];
      return { data: all.slice((page - 1) * pageSize, page * pageSize), total: all.length };
    },
  };
  return state;
}

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error instanceof AppError ? `${error.statusCode} ${error.code}` : String(error);
  }
}

describe('expandStaffRoleAudience (PRC-M190)', () => {
  it('expands every page of a staff role and de-duplicates across roles', async () => {
    const teachers = Array.from({ length: 450 }, (_, i) => ({
      id: `t-${i}`,
      roleIds: ['row-teacher'],
    }));
    const both = { id: 't-0', roleIds: ['row-teacher', 'row-principal'] };
    const p = port([...teachers.slice(1), both]);
    const ids = await expandStaffRoleAudience(TENANT, ['teacher', 'principal'], p, 5000);
    expect(ids).toHaveLength(450);
    expect(new Set(ids).size).toBe(450);
  });

  it('a teacher who is also a parent is reached once, as staff', async () => {
    const ids = await expandStaffRoleAudience(
      TENANT,
      ['teacher'],
      port([{ id: 'u1', roleIds: ['row-teacher', 'row-parent'] }]),
      5000,
    );
    expect(ids).toEqual(['u1']);
  });

  it('DR42: a custom role reaches only members who also hold a built-in staff role', async () => {
    const ids = await expandStaffRoleAudience(
      TENANT,
      ['pta'],
      port([
        { id: 'parent-only', roleIds: ['row-pta', 'row-parent'] },
        { id: 'student-only', roleIds: ['row-pta', 'row-student'] },
        { id: 'teacher', roleIds: ['row-pta', 'row-teacher'] },
      ]),
      5000,
    );
    expect(ids).toEqual(['teacher']);
  });

  it('guardian, parent and student roles are not expandable (no custody bypass)', async () => {
    for (const roleId of ['parent', 'guardian', 'student']) {
      expect(await code(expandStaffRoleAudience(TENANT, [roleId], port([]), 5000))).toBe(
        `422 ${AUDIENCE_NOT_EXPANDABLE}`,
      );
    }
  });

  it('an unknown or foreign-tenant role id is refused', async () => {
    expect(await code(expandStaffRoleAudience(TENANT, ['nope'], port([]), 5000))).toBe(
      `422 ${AUDIENCE_NOT_EXPANDABLE}`,
    );
    expect(
      await code(expandStaffRoleAudience(TENANT, ['teacher'], port([], OTHER_TENANT), 5000)),
    ).toBe(`422 ${AUDIENCE_NOT_EXPANDABLE}`);
  });

  it('an expansion above the cap is refused', async () => {
    const users = Array.from({ length: 6 }, (_, i) => ({ id: `t-${i}`, roleIds: ['row-teacher'] }));
    expect(await code(expandStaffRoleAudience(TENANT, ['teacher'], port(users), 5))).toBe(
      `422 ${AUDIENCE_TOO_LARGE}`,
    );
  });
});

describe('CircularsService.sendCircular with a roles audience (PRC-M190)', () => {
  const users = [
    { id: 'teacher-1', roleIds: ['row-teacher'] },
    { id: 'teacher-2', roleIds: ['row-teacher', 'row-parent'] },
  ];

  it('delivers one row per expanded staff recipient instead of an audience placeholder', async () => {
    const store = new InMemoryCircularStore();
    const service = new CircularsService(store, { staffRecipients: port(users) });
    const draft = await service.createCircular(TENANT, {
      title: 'Staff meeting',
      body: 'Monday 3 pm',
      audienceType: 'roles',
      audienceIds: ['teacher'],
      channels: ['in_app'],
    });
    const sent = await service.sendCircular(TENANT, draft.id);
    expect(sent.status).toBe('sent');
    const logs = (await service.listDeliveryLogs(TENANT, {})).data;
    expect(logs.map((l) => l.recipientId).sort()).toEqual(['teacher-1', 'teacher-2']);
  });

  it('a parent-role circular is refused with 422 and the draft stays unclaimed', async () => {
    const store = new InMemoryCircularStore();
    const service = new CircularsService(store, { staffRecipients: port(users) });
    const draft = await service.createCircular(TENANT, {
      title: 'Parents',
      body: 'Notice',
      audienceType: 'roles',
      audienceIds: ['parent'],
      channels: ['in_app'],
    });
    expect(await code(service.sendCircular(TENANT, draft.id))).toBe(
      `422 ${AUDIENCE_NOT_EXPANDABLE}`,
    );
    expect((await service.getCircular(TENANT, draft.id)).status).toBe('draft');
    expect((await service.listDeliveryLogs(TENANT, {})).data).toEqual([]);
  });

  it('explicit recipientIds keep the PRC-M193 path unchanged', async () => {
    const store = new InMemoryCircularStore();
    const service = new CircularsService(store, { staffRecipients: port(users) });
    const draft = await service.createCircular(TENANT, {
      title: 'Named',
      body: 'Notice',
      audienceType: 'roles',
      audienceIds: ['parent'],
      recipientIds: ['someone'],
      channels: ['in_app'],
    });
    await service.sendCircular(TENANT, draft.id);
    const logs = (await service.listDeliveryLogs(TENANT, {})).data;
    expect(logs.map((l) => l.recipientId)).toEqual(['someone']);
  });
});
