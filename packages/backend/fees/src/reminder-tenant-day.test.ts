/**
 * AIT-T06-007: one reminder per invoice, channel and school (tenant) day.
 *
 * The PRC-L106 message id carried the UTC date of the send, so a run at 00:15 IST
 * (the previous UTC day) and one at 09:00 IST on the same school day both sent.
 */
import { describe, expect, it } from 'vitest';
import { FeesService } from './fees-service.js';
import { InMemoryFeesRepository } from './in-memory-repository.js';
import { SandboxPaymentAdapter } from './payment-adapter.js';

const TENANT = '00000000-0000-4000-8000-000000000001';
const STUDENT = '00000000-0000-4000-8000-000000000091';

/** IST wall-clock instant (UTC+05:30). */
const ist = (date: string, hh: number, mm = 0) =>
  new Date(
    Date.parse(`${date}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`) -
      330 * 60_000,
  );

describe('AIT-T06-007 reminder de-duplication uses the tenant day', () => {
  it('a second run on the same IST day is a replay, also across the UTC midnight', async () => {
    const service = new FeesService(new InMemoryFeesRepository(), new SandboxPaymentAdapter(), {
      timeZone: async () => 'Asia/Kolkata',
    });
    const invoice = await service.createInvoice(TENANT, 'bursar', {
      studentId: STUDENT,
      title: 'Overdue tuition',
      amountCents: 10_000,
      dueAt: '2027-04-01T00:00:00.000Z',
    });

    // 00:15 IST on 2027-04-13 is 2027-04-12T18:45Z (UTC day 2027-04-12).
    const night = await service.sendReminders(
      TENANT,
      'bursar',
      { invoiceIds: [invoice.id], channels: ['email'] },
      ist('2027-04-13', 0, 15),
    );
    expect(night.results[0]).toMatchObject({
      messageId: `sandbox-email:fees:${TENANT}:${invoice.id}:2027-04-13`,
    });
    expect(night.results[0]!.skippedReason).toBeFalsy();

    const morning = await service.sendReminders(
      TENANT,
      'bursar',
      { invoiceIds: [invoice.id], channels: ['email'] },
      ist('2027-04-13', 9),
    );
    expect(morning.results[0]).toMatchObject({
      skippedReason: 'already_sent',
      messageId: night.results[0]!.messageId,
    });
    expect(await service.listReminderSendAudits(TENANT)).toHaveLength(1);

    // The next IST day sends again.
    const nextDay = await service.sendReminders(
      TENANT,
      'bursar',
      { invoiceIds: [invoice.id], channels: ['email'] },
      ist('2027-04-14', 0, 15),
    );
    expect(nextDay.results[0]!.skippedReason).toBeFalsy();
    expect(await service.listReminderSendAudits(TENANT)).toHaveLength(2);
  });
});
