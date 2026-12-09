'use server';

/**
 * Server Actions for audit retention (G-913).
 */
import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import { GatewayError } from '@/lib/api/gateway';
import { canAccessDashboardDomain } from '@/lib/auth/domain-route-guards';
import { requireSession } from '@/lib/auth/server';
import {
  runAuditArchival,
  saveAuditRetention,
  verifyAuditChain,
  type AuditChainVerification,
} from '@/lib/api/platform.server';

import { AUDIT_RETENTION_MAX_MONTHS, minAuditRetentionMonths } from './retention-policy';
import { genericActionErrorMessage } from '@/lib/api/action-error';

export interface AuditActionState {
  status: 'idle' | 'success' | 'error';
  message?: string;
  fieldErrors?: Record<string, string>;
}

const PLATFORM_REQUIRED: AuditActionState = {
  status: 'error',
  message: 'Platform administrator access is required.',
};

/**
 * AIT-T01-004: the tenant admin reads its own audit log, but retention,
 * archival and chain verification stay platform control-plane actions
 * (gateway `platform`). Refused here before any gateway call.
 */
async function isPlatformSession(): Promise<boolean> {
  const session = await requireSession('/audit-logs');
  return canAccessDashboardDomain(session, 'billing');
}

function fail(error: unknown, fallback: string): AuditActionState {
  if (error instanceof GatewayError) {
    if (error.status === 403) {
      return { status: 'error', message: 'Platform administrator access is required.' };
    }
  }
  return { status: 'error', message: genericActionErrorMessage(error, fallback) };
}

function buildRetentionSchema() {
  const min = minAuditRetentionMonths();
  return z.object({
    retentionMonths: z
      .number()
      .int()
      .min(min, `At least ${min} months`)
      .max(AUDIT_RETENTION_MAX_MONTHS, `At most ${AUDIT_RETENTION_MAX_MONTHS} months`),
    archivalEnabled: z.boolean(),
    archivalDestination: z.string().trim().max(500).nullable(),
  });
}

export async function saveRetentionAction(input: {
  retentionMonths: number;
  archivalEnabled: boolean;
  archivalDestination: string | null;
}): Promise<AuditActionState> {
  if (!(await isPlatformSession())) return PLATFORM_REQUIRED;
  const parsed = buildRetentionSchema().safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.error.flatten().fieldErrors)) {
      if (v?.[0]) fieldErrors[k] = v[0];
    }
    return { status: 'error', message: 'Validation failed', fieldErrors };
  }
  try {
    await saveAuditRetention({
      ...parsed.data,
      archivalDestination: parsed.data.archivalDestination || null,
    });
    revalidatePath('/audit-logs');
    return { status: 'success', message: 'Retention policy saved' };
  } catch (error) {
    return fail(error, 'Could not save retention policy');
  }
}

export async function runArchivalAction(): Promise<AuditActionState> {
  if (!(await isPlatformSession())) return PLATFORM_REQUIRED;
  try {
    const result = await runAuditArchival();
    revalidatePath('/audit-logs');
    return {
      status: 'success',
      message: `Archived ${result.archivedCount.toLocaleString()} entr${
        result.archivedCount === 1 ? 'y' : 'ies'
      } older than ${new Date(result.cutoffDate).toISOString().slice(0, 10)}`,
    };
  } catch (error) {
    return fail(error, 'Could not run archival');
  }
}

/**
 * PRC-M085: full hash-chain verification is an explicit action, not part of
 * every audit-log page load, so page latency does not grow with the table.
 */
export async function verifyAuditChainAction(): Promise<{
  verification: AuditChainVerification | null;
  forbidden: boolean;
}> {
  if (!(await isPlatformSession())) return { verification: null, forbidden: true };
  const result = await verifyAuditChain();
  return { verification: result.data ?? null, forbidden: result.access === 'forbidden' };
}
