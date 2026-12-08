/**
 * Pure verdict for the t09 gitleaks wrapper (scanners.ts), kept apart so it can
 * be unit-tested without running the scanner entry.
 */

export interface GitleaksFinding {
  RuleID?: string;
  File?: string;
  StartLine?: number;
  Description?: string;
}

export interface GitleaksOutcome {
  findings: GitleaksFinding[];
  /** False when the scanner could not run at all (no docker): recorded as skip. */
  ran: boolean;
  /** Set when the scanner ran but gave no usable report: recorded as a failure. */
  failed?: boolean;
  note: string;
}

/**
 * Judges a gitleaks run. Fails closed: a missing report, or one that is not a
 * JSON array, is a failed scan, never "0 findings".
 */
export function gitleaksVerdict(
  run: { error?: string; status: number | null },
  reportText: string | undefined,
): GitleaksOutcome {
  if (run.error) return { findings: [], ran: false, note: `docker unavailable: ${run.error}` };
  const exit = `exit ${String(run.status)}`;
  if (reportText === undefined) {
    return { findings: [], ran: true, failed: true, note: `no report written (${exit})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(reportText);
  } catch (e) {
    return {
      findings: [],
      ran: true,
      failed: true,
      note: `report parse error (${exit}): ${(e as Error).message}`,
    };
  }
  if (!Array.isArray(parsed)) {
    return { findings: [], ran: true, failed: true, note: `report is not a JSON array (${exit})` };
  }
  return { findings: parsed as GitleaksFinding[], ran: true, note: exit };
}
