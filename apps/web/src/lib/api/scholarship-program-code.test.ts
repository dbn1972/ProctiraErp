/**
 * PRC-M482: the scholarship programme code is a real field. The client sends
 * `code` instead of a "Code:" line in the description, reads the code column,
 * and splits a legacy "Code:" line out of old descriptions so an edit can
 * neither drop nor duplicate it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GatewayError } from './gateway';
const gatewayFetch = vi.fn();
vi.mock('./gateway', async () => {
  const actual = await vi.importActual<typeof import('./gateway')>('./gateway');
  return { ...actual, gatewayFetch: (...args: unknown[]) => gatewayFetch(...args) };
});
import {
  createScholarshipProgram,
  getScholarshipProgram,
  splitLegacyProgramCode,
  updateScholarshipProgram,
} from './scholarships';

const PROGRAM = {
  id: 'p1',
  name: 'Merit Award',
  status: 'open',
  totalSlots: 10,
  currency: 'INR',
  amountPerRecipientCents: 100_000,
  applicationStartDate: '2026-01-01',
  applicationEndDate: '2026-02-01',
};

function ok<T>(data: T) {
  return { ok: true, status: 200, data };
}

beforeEach(() => gatewayFetch.mockReset());

describe('scholarship programme code field (PRC-M482)', () => {
  it('creates with a code field and keeps the description free of it', async () => {
    gatewayFetch.mockResolvedValueOnce(ok({ ...PROGRAM, code: 'AEA-2026', description: 'Need' }));
    const created = await createScholarshipProgram({
      name: 'Merit Award',
      code: ' aea-2026 ',
      description: 'Need',
      applicationStartDate: '2026-01-01',
      applicationEndDate: '2026-02-01',
      totalSlots: 10,
      awardAmount: 1000,
    });
    const init = gatewayFetch.mock.calls[0]![1] as { json: Record<string, unknown> };
    expect(init.json.code).toBe('AEA-2026');
    expect(init.json.description).toBe('Need');
    expect(String(init.json.description)).not.toContain('Code:');
    expect(created.code).toBe('AEA-2026');
    expect(created.codeFromLegacyDescription).toBeUndefined();
  });

  it('reads the code column and strips a stale legacy line from the description', async () => {
    gatewayFetch.mockResolvedValueOnce(
      ok({ ...PROGRAM, code: 'NEW-1', description: 'Code: OLD-1\nMerit-based award' }),
    );
    const program = await getScholarshipProgram('p1');
    expect(program?.code).toBe('NEW-1');
    expect(program?.description).toBe('Merit-based award');
    expect(program?.codeFromLegacyDescription).toBeUndefined();
  });

  it('falls back to a legacy "Code:" line once and flags it for the next save', async () => {
    gatewayFetch.mockResolvedValueOnce(
      ok({ ...PROGRAM, code: null, description: 'Code: nms-2026\nMerit-based award' }),
    );
    const program = await getScholarshipProgram('p1');
    expect(program?.code).toBe('NMS-2026');
    expect(program?.description).toBe('Merit-based award');
    expect(program?.codeFromLegacyDescription).toBe(true);
  });

  it('sends code on update when given', async () => {
    gatewayFetch.mockResolvedValueOnce(ok({ ...PROGRAM, code: 'NMS-2026', description: 'x' }));
    await updateScholarshipProgram('p1', { code: 'NMS-2026', description: 'x' });
    const init = gatewayFetch.mock.calls[0]![1] as {
      method: string;
      json: Record<string, unknown>;
    };
    expect(init.method).toBe('PUT');
    expect(init.json).toMatchObject({ code: 'NMS-2026', description: 'x' });
  });

  it('moves a valid legacy code into the column on edit', async () => {
    gatewayFetch.mockResolvedValueOnce(ok({ ...PROGRAM, code: 'MERIT', description: 'Need' }));
    await updateScholarshipProgram(
      'p1',
      { name: 'Merit Award', description: 'Need' },
      {
        legacyCode: 'merit',
      },
    );
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
    const init = gatewayFetch.mock.calls[0]![1] as { json: Record<string, unknown> };
    expect(init.json).toMatchObject({ code: 'MERIT', description: 'Need' });
  });
  it('still saves an edit whose legacy code duplicates another programme (409)', async () => {
    gatewayFetch
      .mockRejectedValueOnce(
        new GatewayError({ status: 409, code: 'CONFLICT', message: 'code already in use' }),
      )
      .mockResolvedValueOnce(ok({ ...PROGRAM, code: null, description: 'Code: MERIT\nNeed' }));
    const saved = await updateScholarshipProgram(
      'p1',
      { name: 'Merit Award', description: 'Need' },
      { legacyCode: 'MERIT' },
    );
    expect(gatewayFetch).toHaveBeenCalledTimes(2);
    const first = gatewayFetch.mock.calls[0]![1] as { json: Record<string, unknown> };
    const retry = gatewayFetch.mock.calls[1]![1] as { json: Record<string, unknown> };
    expect(first.json.code).toBe('MERIT');
    expect(retry.json).not.toHaveProperty('code');
    expect(retry.json.name).toBe('Merit Award');
    // The code is kept in the description, not lost.
    expect(retry.json.description).toBe('Code: MERIT\nNeed');
    expect(saved.code).toBe('MERIT');
    expect(saved.codeFromLegacyDescription).toBe(true);
  });
  it('keeps a legacy code the column cannot hold in the description', async () => {
    const tooLong = 'A'.repeat(33);
    for (const legacyCode of ['-LEAD', tooLong]) {
      gatewayFetch.mockReset();
      gatewayFetch.mockResolvedValueOnce(ok({ ...PROGRAM, code: null, description: 'x' }));
      await updateScholarshipProgram('p1', { description: 'Need' }, { legacyCode });
      expect(gatewayFetch).toHaveBeenCalledTimes(1);
      const init = gatewayFetch.mock.calls[0]![1] as { json: Record<string, unknown> };
      expect(init.json).not.toHaveProperty('code');
      expect(init.json.description).toBe(`Code: ${legacyCode}\nNeed`);
    }
  });
  it('does not retry an unrelated failure', async () => {
    gatewayFetch.mockRejectedValueOnce(
      new GatewayError({ status: 500, code: 'INTERNAL', message: 'boom' }),
    );
    await expect(
      updateScholarshipProgram('p1', { description: 'Need' }, { legacyCode: 'MERIT' }),
    ).rejects.toBeInstanceOf(GatewayError);
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
  });
  it('splits only a whole "Code:" line', () => {
    expect(splitLegacyProgramCode('Intro\nCode: ab-12\nTail')).toEqual({
      code: 'AB-12',
      description: 'Intro\nTail',
    });
    expect(splitLegacyProgramCode('Code: X1')).toEqual({ code: 'X1', description: null });
    expect(splitLegacyProgramCode('Postal Code: 751001 required')).toEqual({
      code: null,
      description: 'Postal Code: 751001 required',
    });
    expect(splitLegacyProgramCode(null)).toEqual({ code: null, description: null });
  });
});
