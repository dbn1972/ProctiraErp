/**
 * G-003 — Gateway mount matrix consistency tests.
 *
 * Ensures `DOMAIN_REGISTRAR_NAMES` (exported from `domain-plugins.ts`), the
 * curated mounted/unmounted package lists, and `MOUNT_MATRIX` stay aligned.
 *
 * W1-ARCH-06: registrar names come from the executable
 * `DOMAIN_REGISTRAR_NAMES` export (not source scraping). Composition and
 * persistence are proven in `arch06-mount-composition.test.ts`.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { DOMAIN_REGISTRAR_NAMES } from './domain-plugins.js';
import {
  EXPECTED_MOUNTED,
  EXPECTED_PARKED,
  EXPECTED_UNMOUNTED,
  MATRIX_BACKEND_PACKAGES,
  MATRIX_REGISTRAR_NAMES,
  MOUNT_MATRIX,
  PARKED_GATEWAY_PREFIXES,
  PLUGIN_EXPORT_ALLOWLIST,
  RETIRED_PACKAGES,
} from './mount-matrix.js';
import { PATH_RESOURCE_MAP, resourceForApiPath, UNMAPPED_API_RESOURCE } from './rbac-registry.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '../../..');
const BACKEND_PACKAGES_DIR = join(REPO_ROOT, 'packages/backend');
const MATRIX_DOC = join(REPO_ROOT, 'docs/audits/GATEWAY_MOUNT_MATRIX.md');

function listBackendPackageDirs(): string[] {
  return readdirSync(BACKEND_PACKAGES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * W1-ARCH-05 — detect packages that export a Fastify plugin via `fp(...)`
 * / `fastify-plugin` in their public entry or `*-plugin.ts` sources.
 * Static export detection remains intentional (cannot execute unmounted
 * packages without mounting them); composition is covered by W1-ARCH-06.
 */
function packagesExportingFastifyPlugin(): string[] {
  const exporting: string[] = [];
  for (const pkg of listBackendPackageDirs()) {
    const srcDir = join(BACKEND_PACKAGES_DIR, pkg, 'src');
    let files: string[] = [];
    try {
      files = readdirSync(srcDir).filter(
        (name) => name.endsWith('-plugin.ts') || name === 'plugin.ts' || name === 'index.ts',
      );
    } catch {
      continue;
    }
    const hit = files.some((file) => {
      const source = readFileSync(join(srcDir, file), 'utf8');
      return (
        /from ['"]fastify-plugin['"]/.test(source) &&
        (/\bfp\s*\(/.test(source) ||
          /fastify-plugin\s*\(/.test(source) ||
          /export const \w+Plugin\b/.test(source))
      );
    });
    if (hit) exporting.push(pkg);
  }
  return exporting.sort();
}

function mountedBackendPackages(): Set<string> {
  return new Set(
    MOUNT_MATRIX.filter((row) => row.mounted && !row.package.endsWith('-ui')).map(
      (row) => row.package,
    ),
  );
}

describe('G-003 gateway mount matrix', () => {
  const domainRegistrarNames = [...DOMAIN_REGISTRAR_NAMES];

  it('exports DOMAIN_REGISTRAR_NAMES and lists unique registrar names', () => {
    expect(domainRegistrarNames.length).toBeGreaterThan(0);
    expect(new Set(domainRegistrarNames).size).toBe(domainRegistrarNames.length);
  });

  it('fails if domain-plugins adds a registrar name not in the matrix', () => {
    const matrixSet = new Set(MATRIX_REGISTRAR_NAMES);
    const missing = domainRegistrarNames.filter((name) => !matrixSet.has(name));
    expect(missing, `Add matrix rows for new registrars: ${missing.join(', ')}`).toEqual([]);
  });

  it('fails if the matrix documents a registrar not present in DOMAIN_REGISTRARS', () => {
    const liveSet = new Set(domainRegistrarNames);
    const orphaned = MATRIX_REGISTRAR_NAMES.filter((name) => !liveSet.has(name));
    expect(orphaned, `Remove stale registrar rows: ${orphaned.join(', ')}`).toEqual([]);
  });

  it('accounts for every package in EXPECTED_MOUNTED as mounted in the matrix', () => {
    for (const pkg of EXPECTED_MOUNTED) {
      const row = MOUNT_MATRIX.find((entry) => entry.package === pkg);
      expect(row, `EXPECTED_MOUNTED package missing from MOUNT_MATRIX: ${pkg}`).toBeDefined();
      expect(row!.mounted, `${pkg} should be mounted: true`).toBe(true);
    }
  });

  it('documents every package in EXPECTED_UNMOUNTED as unmounted', () => {
    for (const pkg of EXPECTED_UNMOUNTED) {
      const row = MOUNT_MATRIX.find((entry) => entry.package === pkg);
      expect(row, `EXPECTED_UNMOUNTED package missing from MOUNT_MATRIX: ${pkg}`).toBeDefined();
      expect(row!.mounted, `${pkg} should be mounted: false`).toBe(false);
    }
  });

  it('G-605: EXPECTED_PARKED packages are unmounted with parkedReason', () => {
    // Topic 15 (2026-11-21) retired six parked packages; three remain parked.
    expect(EXPECTED_PARKED.length).toBeGreaterThanOrEqual(3);
    for (const pkg of EXPECTED_PARKED) {
      const row = MOUNT_MATRIX.find((entry) => entry.package === pkg);
      expect(row, `PARKED package missing from matrix: ${pkg}`).toBeDefined();
      expect(row!.mounted).toBe(false);
      expect(row!.parked, `${pkg} should have parked: true`).toBe(true);
      expect(row!.parkedReason, `${pkg} needs parkedReason`).toMatch(
        /G-605|G-924|PARKED|MOUNT via/i,
      );
      expect(EXPECTED_UNMOUNTED).toContain(pkg);
    }
  });

  it('G-924: every unmounted matrix row carries a decision (no unmounted-undecided rows)', () => {
    const undecided = MOUNT_MATRIX.filter(
      (row) => !row.mounted && !(row.parked && row.parkedReason && row.parkedReason.length > 20),
    ).map((row) => row.package);
    expect(undecided, `Unmounted rows without a decision: ${undecided.join(', ')}`).toEqual([]);
    expect([...EXPECTED_PARKED].sort()).toEqual([...EXPECTED_UNMOUNTED].sort());
  });

  it('keeps EXPECTED_MOUNTED and EXPECTED_UNMOUNTED disjoint and complete vs matrix packages', () => {
    const unmounted = new Set(EXPECTED_UNMOUNTED);
    const overlap = EXPECTED_MOUNTED.filter((pkg) => unmounted.has(pkg));
    expect(overlap, `Packages in both curated lists: ${overlap.join(', ')}`).toEqual([]);

    const curated = new Set([...EXPECTED_MOUNTED, ...EXPECTED_UNMOUNTED]);
    const matrixPkgs = new Set(MATRIX_BACKEND_PACKAGES);
    const missingFromCurated = [...matrixPkgs].filter((pkg) => !curated.has(pkg));
    const extraInCurated = [...curated].filter((pkg) => !matrixPkgs.has(pkg));
    expect(
      missingFromCurated,
      `Matrix backend packages missing from curated lists: ${missingFromCurated.join(', ')}`,
    ).toEqual([]);
    expect(
      extraInCurated,
      `Curated lists reference unknown matrix packages: ${extraInCurated.join(', ')}`,
    ).toEqual([]);
  });

  it('covers every packages/backend/* directory in the matrix', () => {
    const onDisk = listBackendPackageDirs();
    const matrixPkgs = new Set(MATRIX_BACKEND_PACKAGES);
    const missing = onDisk.filter((pkg) => !matrixPkgs.has(pkg));
    const extra = [...matrixPkgs].filter((pkg) => !onDisk.includes(pkg));
    expect(missing, `Backend packages missing from matrix: ${missing.join(', ')}`).toEqual([]);
    expect(extra, `Matrix packages with no backend dir: ${extra.join(', ')}`).toEqual([]);
  });

  it('keeps GATEWAY_MOUNT_MATRIX.md present and referencing key packages', () => {
    const doc = readFileSync(MATRIX_DOC, 'utf8');
    expect(doc).toContain('Gateway mount matrix (G-003)');
    expect(doc).toContain(
      '| Package | Mounted? | Prefix(es) | Persistence | RBAC wired? | Notes |',
    );
    for (const pkg of ['student', 'auth', 'workflow', 'billing', 'audit']) {
      expect(doc, `Doc should mention ${pkg}`).toContain(`backend/${pkg}`);
    }
    for (const name of domainRegistrarNames) {
      expect(doc, `Doc should mention registrar \`${name}\``).toContain(`\`${name}\``);
    }
  });

  it('marks mounted matrix rows with at least one prefix', () => {
    for (const row of MOUNT_MATRIX.filter((entry) => entry.mounted)) {
      expect(row.prefixes.length, `${row.package} mounted but has no prefixes`).toBeGreaterThan(0);
    }
  });

  it('W1-ARCH-05: every Fastify-plugin export is mounted or allowlisted', () => {
    const mounted = mountedBackendPackages();
    const allowlisted = new Set(PLUGIN_EXPORT_ALLOWLIST);
    const offenders = packagesExportingFastifyPlugin().filter(
      (pkg) => !mounted.has(pkg) && !allowlisted.has(pkg),
    );
    expect(
      offenders,
      `Exporting Fastify plugin but neither mounted nor in PLUGIN_EXPORT_ALLOWLIST: ${offenders.join(', ')}`,
    ).toEqual([]);

    for (const pkg of PLUGIN_EXPORT_ALLOWLIST) {
      expect(EXPECTED_UNMOUNTED, `${pkg} allowlisted but not in EXPECTED_UNMOUNTED`).toContain(pkg);
      expect(EXPECTED_PARKED, `${pkg} allowlisted but not PARKED`).toContain(pkg);
    }
  });

  it('W1-ARCH-05: PLUGIN_EXPORT_ALLOWLIST equals EXPECTED_UNMOUNTED', () => {
    expect([...PLUGIN_EXPORT_ALLOWLIST].sort()).toEqual([...EXPECTED_UNMOUNTED].sort());
  });
});

describe('Topic 15 — retired parked packages (owner decision 2026-11-21)', () => {
  it('retired packages have no backend dir and no matrix row', () => {
    const onDisk = new Set(listBackendPackageDirs());
    for (const row of RETIRED_PACKAGES) {
      expect(onDisk.has(row.package), `${row.package} dir still exists`).toBe(false);
      expect(MATRIX_BACKEND_PACKAGES, row.package).not.toContain(row.package);
      expect(EXPECTED_UNMOUNTED, row.package).not.toContain(row.package);
      expect(PLUGIN_EXPORT_ALLOWLIST, row.package).not.toContain(row.package);
    }
  });

  it('keeps every retired prefix excluded from the service router', () => {
    for (const row of RETIRED_PACKAGES) {
      expect(row.prefixes.length, row.package).toBeGreaterThan(0);
      for (const prefix of row.prefixes) {
        expect(PARKED_GATEWAY_PREFIXES, `${row.package}:${prefix}`).toContain(prefix);
      }
    }
  });
});

describe('G-702 — every mounted prefix has an RBAC resource mapping (default-deny)', () => {
  it('maps each mounted MOUNT_MATRIX prefix to a resource', () => {
    const missing: string[] = [];
    for (const entry of MOUNT_MATRIX) {
      if (!entry.mounted) continue;
      for (const prefix of entry.prefixes) {
        if (prefix === '/auth') continue; // pre-login flows are excluded by design
        const resolved = resourceForApiPath(`/api/v1${prefix}/x`);
        if (!resolved || resolved === UNMAPPED_API_RESOURCE) {
          missing.push(`${entry.package}:${prefix}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('returns the default-deny sentinel for unknown segments', () => {
    expect(resourceForApiPath('/api/v1/definitely-not-mapped/1')).toBe(UNMAPPED_API_RESOURCE);
    expect(resourceForApiPath('/api/v1/services')).toBeUndefined();
    // PRC-L001: apiContractPlugin prefixes are gateway utilities (authenticated, no domain RBAC).
    for (const path of [
      '/api/v1/meta/error-codes',
      '/api/v1/meta/deprecation-policy',
      '/api/v1/meta/deprecated-example',
    ]) {
      expect(resourceForApiPath(path), path).toBeUndefined();
    }
    expect(Object.keys(PATH_RESOURCE_MAP).length).toBeGreaterThan(30);
  });

  it('P0-01: mounted packages with PATH_RESOURCE_MAP prefixes mark rbacWired true', () => {
    const dishonest: string[] = [];
    for (const entry of MOUNT_MATRIX) {
      if (!entry.mounted) {
        expect(entry.rbacWired, `${entry.package} unmounted should not claim rbacWired`).toBe(
          false,
        );
        continue;
      }
      const mappedPrefixes = entry.prefixes.filter((prefix) => {
        if (prefix === '/auth') return false; // auth excluded from path evaluator by design
        const resolved = resourceForApiPath(`/api/v1${prefix}/x`);
        return Boolean(resolved) && resolved !== UNMAPPED_API_RESOURCE;
      });
      if (mappedPrefixes.length === 0) continue;
      if (!entry.rbacWired) {
        dishonest.push(`${entry.package} (${mappedPrefixes.join(', ')})`);
      }
    }
    // auth is mounted + rbacPlugin-registered even though /auth is path-excluded
    const auth = MOUNT_MATRIX.find((e) => e.package === 'auth');
    expect(auth?.rbacWired).toBe(true);
    expect(
      dishonest,
      `Flip rbacWired:true — prefixes already gated: ${dishonest.join('; ')}`,
    ).toEqual([]);
  });
});
