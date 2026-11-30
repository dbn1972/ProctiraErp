/**
 * Manual errata for the t01 manual comparison (§4 of compare.ts).
 *
 * The user manual (Appendix B) is not edited by fix PRs. Where a finding's
 * correct source is the code (role catalogue, gateway, web guards, owner
 * decisions) and the manual is the one that is wrong, an erratum records the
 * corrected expectation so the restored t01 cases assert correct behaviour.
 * Each entry names the finding ids it closes and the source it follows; the
 * manual drift itself is listed in the fix task's manual-drift.md.
 *
 * Kinds:
 * - `cell`: overrides the manual cell for (role, module). With `routes`, only
 *   those screens of the module (the `manual-web` check) use the new value.
 * - `api-read`: a documented read that is not module access. It is left out
 *   of the `manual-api` "any read served" check for that role and module only;
 *   the `screen-data` check still uses every read.
 * - `role`: a manual role that is not in the role catalogue. Its
 *   `manual-role` case passes, naming the erratum.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { manualCellFor, type ManualCell, type ManualMatrix } from './manual-matrix.js';

interface ErratumBase {
  /** Finding ids (AIT-T01-NNN) this erratum closes. */
  findings: string[];
  /** File and constant, or decision row, the corrected expectation follows. */
  source: string;
  role: string;
}

export interface CellErratum extends ErratumBase {
  kind: 'cell';
  module: string;
  value: ManualCell;
  /** Restrict the override to these screens (manual-web only). */
  routes?: string[];
}

export interface ApiReadErratum extends ErratumBase {
  kind: 'api-read';
  module: string;
  path: string;
}

export interface RoleErratum extends ErratumBase {
  kind: 'role';
}

export type ManualErratum = CellErratum | ApiReadErratum | RoleErratum;

export interface ManualErrata {
  $comment?: string;
  entries: ManualErratum[];
}

const HERE = dirname(fileURLToPath(import.meta.url));

export function loadManualErrata(file = join(HERE, 'manual-errata.json')): ManualErrata {
  return JSON.parse(readFileSync(file, 'utf8')) as ManualErrata;
}

const FINDING_ID_RE = /^AIT-T01-\d{3}$/;
const CELL_VALUES: ReadonlySet<string> = new Set(['Y', 'R', '-', 'P', 'S']);

/**
 * Problems with the errata against the current manual extraction and module
 * routes (empty when valid). A `cell` erratum whose value equals the extracted
 * manual cell is stale (the manual was corrected and re-extracted).
 */
export function validateManualErrata(
  errata: ManualErrata,
  manual: ManualMatrix,
  moduleRoutes: {
    modules: Record<string, { screens: Array<{ route: string }>; apiReads: string[] }>;
  },
): string[] {
  const problems: string[] = [];
  const manualRoles = new Set([
    ...manual.columns.map((c) => c.roleId),
    ...manual.otherRoles.flatMap((o) => o.roleIds),
  ]);
  errata.entries.forEach((e, i) => {
    const at = `entry ${i} (${e.kind} ${e.role})`;
    if (!Array.isArray(e.findings) || e.findings.length === 0) {
      problems.push(`${at}: names no finding`);
    } else {
      for (const f of e.findings) {
        if (!FINDING_ID_RE.test(f)) problems.push(`${at}: bad finding id ${f}`);
      }
    }
    if (typeof e.source !== 'string' || e.source.trim() === '') {
      problems.push(`${at}: empty source`);
    }
    if (!e.role) problems.push(`${at}: no role`);
    if (e.kind === 'role') {
      if (!manualRoles.has(e.role)) problems.push(`${at}: the manual does not name this role`);
      return;
    }
    if (!manual.modules.includes(e.module)) {
      problems.push(`${at}: unknown manual module ${e.module}`);
      return;
    }
    const mr = moduleRoutes.modules[e.module];
    if (e.kind === 'cell') {
      if (!CELL_VALUES.has(e.value)) problems.push(`${at}: bad cell value ${e.value}`);
      const current = manualCellFor(manual, e.role, e.module)?.value;
      if (current === e.value) {
        problems.push(`${at}: stale, the manual cell is already ${e.value}`);
      }
      for (const r of e.routes ?? []) {
        if (!mr?.screens.some((s) => s.route === r)) {
          problems.push(`${at}: route ${r} is not a screen of ${e.module}`);
        }
      }
      return;
    }
    if (!mr?.apiReads.includes(e.path)) {
      problems.push(`${at}: ${e.path} is not an API read of ${e.module}`);
    }
  });
  return problems;
}

/** Lookups compare.ts applies on top of the extracted manual. */
export interface ManualErrataIndex {
  /** The manual cell with any `cell` erratum applied (`route` selects route-scoped ones). */
  cellFor(
    manual: ManualMatrix,
    roleId: string,
    module: string,
    part?: string,
    route?: string,
  ): ReturnType<typeof manualCellFor>;
  /** True when `path` is a documented non-module read for (role, module). */
  isDocumentedRead(roleId: string, module: string, path: string): boolean;
  /** The `role` erratum for a manual role outside the catalogue, if any. */
  roleErratum(roleId: string): RoleErratum | undefined;
}

export function indexManualErrata(errata: ManualErrata | undefined): ManualErrataIndex {
  const entries = errata?.entries ?? [];
  const cells = entries.filter((e): e is CellErratum => e.kind === 'cell');
  const reads = entries.filter((e): e is ApiReadErratum => e.kind === 'api-read');
  const roles = entries.filter((e): e is RoleErratum => e.kind === 'role');
  return {
    cellFor(manual, roleId, module, part, route) {
      const base = manualCellFor(manual, roleId, module, part);
      const hit = cells.find(
        (e) =>
          e.role === roleId &&
          e.module === module &&
          (!e.routes || (route !== undefined && e.routes.includes(route))),
      );
      if (!hit) return base;
      return { value: hit.value, notes: [], implied: false };
    },
    isDocumentedRead(roleId, module, path) {
      return reads.some((e) => e.role === roleId && e.module === module && e.path === path);
    },
    roleErratum(roleId) {
      return roles.find((e) => e.role === roleId);
    },
  };
}
