/**
 * Statutory reports client (statutory program PR-A). Server-only: wraps
 * `gatewayFetch` for /reports/statutory (catalogue, generate, artifact link).
 * The gateway `statutory-report` resource admits the call; the report package
 * decides each report key, so the catalogue lists only entitled reports.
 */
import { gatewayFetch } from './gateway';
import { fetchList } from './list-result';

export type StatutoryReportFormat = 'PDF' | 'XLSX' | 'CSV';

export interface StatutoryReportFilter {
  key: string;
  label: string;
  type: 'text' | 'date' | 'select' | 'number';
  required?: boolean;
  /** Fixed choices (e.g. the CBSE class level); the screen renders a select. */
  options?: Array<{ value: string; label: string }>;
}

export interface StatutoryFormatSource {
  title: string;
  url: string | null;
  version: string;
  retrievedOn: string;
  status: 'verified' | 'unverified' | 'no-official-format';
  note: string;
}

export interface StatutoryReportDefinition {
  reportKey: string;
  name: string;
  authority: string;
  description: string;
  format: StatutoryReportFormat[];
  filters: StatutoryReportFilter[];
  formatStatus: StatutoryFormatSource['status'];
  formatLabel: string;
  verificationLabel: string | null;
  formatSource: StatutoryFormatSource;
  /** PR-CBSE: custom_data keys the school must define for this report. */
  customFields?: { student: string[]; institution: string[] };
}

export interface StatutoryRun {
  id: string;
  templateName: string;
  generatedAt: string;
  format: StatutoryReportFormat;
  status: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED';
  artifactId: string | null;
  sha256: string | null;
}

export async function listStatutoryReports(): Promise<{
  reports: StatutoryReportDefinition[];
  ok: boolean;
}> {
  const result = await fetchList<StatutoryReportDefinition>('/reports/statutory/catalogue', {
    next: { revalidate: 0 },
  });
  return { reports: result.ok ? result.items : [], ok: result.ok };
}

export async function generateStatutoryReport(input: {
  reportKey: string;
  format: string;
  filters: Record<string, string>;
}): Promise<{ run: StatutoryRun | null; error?: string; status: number }> {
  const result = await gatewayFetch<StatutoryRun>('/reports/statutory/generate', {
    method: 'POST',
    json: input,
    throwOnError: false,
  });
  if (result.ok && result.data) return { run: result.data, status: result.status };
  return {
    run: null,
    status: result.status,
    error: result.error?.message ?? 'Failed to generate the statutory report',
  };
}

/** A fresh signed download path (relative to /api/v1) for a statutory artifact. */
export async function getStatutoryDownloadPath(artifactId: string): Promise<string | null> {
  const result = await gatewayFetch<{ downloadUrl?: string }>(
    `/reports/statutory/artifacts/${encodeURIComponent(artifactId)}`,
    { throwOnError: false, next: { revalidate: 0 } },
  );
  const url = result.ok ? result.data?.downloadUrl : undefined;
  if (!url) return null;
  const parsed = new URL(url, 'http://gateway.invalid');
  const token = parsed.searchParams.get('token');
  if (!token) return null;
  return `/reports/statutory/artifacts/${encodeURIComponent(artifactId)}/download?token=${encodeURIComponent(token)}`;
}
