/**
 * Demo and placeholder surfaces (topic 17 Option A, owner-approved 2026-10-27:
 * "Hide demo/placeholder surfaces behind flags off by default").
 *
 * `WEB_DEMO_SURFACES=true` shows screens that only demonstrate a design and are
 * not backed by a live capability (PRC-L038 data-warehouse field mapping and
 * KPI placeholders, PRC-L424 GIS map viewer). Unset or any other value hides
 * them. The flag is server-side: evaluate it in a Server Component and pass the
 * result down as a prop.
 */
export function demoSurfacesEnabled(): boolean {
  return process.env['WEB_DEMO_SURFACES']?.trim().toLowerCase() === 'true';
}
