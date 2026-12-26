/**
 * Lookup data sources for institution forms (areas, types, sectors, ownership).
 *
 * PRC-M155 / PRC-M290: types, sectors and ownership come from the backend
 * catalogue (`GET /institutions/lookups`, db/sql/379); areas from the area
 * tree. A failed read is an error state for the form, never invented options.
 */
import { getInstitutionLookups, listAreaTree, type InstitutionLookupCatalogue } from './api';
import type { AreaNode } from './types';

export interface LookupOption {
  id: string;
  name: string;
}

/** Label shown by the form alert when the catalogue read fails. */
export const CATALOGUE_LOOKUP_ERROR = 'type, sector and ownership options';

function flattenAreas(nodes: AreaNode[], depth = 0): LookupOption[] {
  return nodes.flatMap((node) => {
    const indent = '— '.repeat(depth);
    const self: LookupOption = { id: node.id, name: `${indent}${node.name}` };
    return node.children && node.children.length > 0
      ? [self, ...flattenAreas(node.children, depth + 1)]
      : [self];
  });
}

/**
 * PRC-M155: loads area options and reports whether the read failed. Never
 * substitutes invented areas.
 */
export async function loadAreaOptionsResult(): Promise<{ data: LookupOption[]; error: boolean }> {
  try {
    const tree = await listAreaTree();
    return { data: flattenAreas(tree), error: false };
  } catch (error) {
    // eslint-disable-next-line no-console -- server-side diagnostic for a failed lookup read
    console.error('[institutions] failed to load areas', error);
    return { data: [], error: true };
  }
}

/**
 * Loads area options for filter UIs and label resolution. Returns an empty list
 * on failure (PRC-M155: no fake fallback). `options.fallback` is accepted for
 * backwards compatibility and ignored.
 */
export async function loadAreaOptions(_options?: { fallback?: boolean }): Promise<LookupOption[]> {
  return (await loadAreaOptionsResult()).data;
}

/**
 * PRC-M155: loads the type/sector/ownership catalogue and reports whether the
 * read failed. Never substitutes invented options.
 */
export async function loadCatalogueOptionsResult(): Promise<{
  data: { types: LookupOption[]; sectors: LookupOption[]; ownerships: LookupOption[] };
  error: boolean;
}> {
  const toOptions = (entries: InstitutionLookupCatalogue['types']): LookupOption[] =>
    entries.map((entry) => ({ id: entry.id, name: entry.name }));
  try {
    const catalogue = await getInstitutionLookups();
    return {
      data: {
        types: toOptions(catalogue.types ?? []),
        sectors: toOptions(catalogue.sectors ?? []),
        ownerships: toOptions(catalogue.ownerships ?? []),
      },
      error: false,
    };
  } catch (error) {
    // eslint-disable-next-line no-console -- server-side diagnostic for a failed lookup read
    console.error('[institutions] failed to load type/sector/ownership lookups', error);
    return { data: { types: [], sectors: [], ownerships: [] }, error: true };
  }
}

/** Type options for filters and label resolution; empty on failure (PRC-M155). */
export async function loadTypeOptions(): Promise<LookupOption[]> {
  return (await loadCatalogueOptionsResult()).data.types;
}

export async function loadSectorOptions(): Promise<LookupOption[]> {
  return (await loadCatalogueOptionsResult()).data.sectors;
}

export async function loadOwnershipOptions(): Promise<LookupOption[]> {
  return (await loadCatalogueOptionsResult()).data.ownerships;
}

export async function loadInstitutionFormLookups() {
  const [areas, catalogue] = await Promise.all([
    loadAreaOptionsResult(),
    loadCatalogueOptionsResult(),
  ]);
  /** Lookups that failed to load; the form shows an alert and disables submit. */
  const lookupErrors: string[] = [
    ...(areas.error ? ['areas'] : []),
    ...(catalogue.error ? [CATALOGUE_LOOKUP_ERROR] : []),
  ];
  return { areas: areas.data, ...catalogue.data, lookupErrors };
}

/**
 * Resolve a lookup id to a human label. Falls back to a title-cased slug when the
 * institution API returns codes like `school` / `private` instead of lookup UUIDs.
 */
export function resolveLookupLabel(options: LookupOption[], id: string): string {
  const matched = options.find((o) => o.id === id);
  if (matched) {
    return matched.name.replace(/^(—\s)+/, '').trim();
  }
  if (!id) return '';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    return '';
  }
  // Stored labels such as "Pre-Primary" already contain capitals or spaces.
  // Slugs such as "school" and "pre-primary" are title-cased.
  if (/[A-Z]/.test(id.slice(1)) || /\s/.test(id)) return id.trim();
  return id.charAt(0).toUpperCase() + id.slice(1).replace(/[-_]/g, ' ');
}
