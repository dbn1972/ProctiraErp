/**
 * Injection phase of the t09 live suite.
 *
 * Authenticated (tenant-S admin) probes of query params and JSON body fields
 * on sampled read and write routes with the payload corpus (SQL, time-based
 * SQLi, NoSQL operators, header CRLF, SSTI, path traversal, oversized,
 * unicode) plus a CSV/formula sweep of export routes.
 *
 * Expected: a clean 4xx validation or a safe 2xx with no payload effect.
 * Flags (findings): a 5xx crash, a time-based SQLi latency above threshold,
 * a payload reflected unescaped in the body, or an export CSV with a live
 * formula cell.
 */
import {
  type ApiResponse,
  type ApiRoute,
  type FindingsWriter,
  type ResultsRecorder,
} from '../../foundation/index.js';

import { moduleOf, type SecurityHarness } from './harness.js';
import { bodyPayloads, isReflected, unsafeFormulaCells, type Payload } from './payloads.js';

const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';
const SLEEP_THRESHOLD_MS = 2500;
const QUERY_PARAMS = ['q', 'search', 'filter', 'name', 'sort'];
const BODY_FIELDS = ['name', 'title', 'description', 'search', 'query', 'code', 'notes'];

function resolvePath(r: ApiRoute): string {
  return r.path.replace(/:[^/]+/g, PLACEHOLDER_ID);
}

function evaluate(p: Payload, res: ApiResponse): { ok: boolean; note: string; finding?: boolean } {
  if (res.status >= 500) {
    return { ok: false, finding: true, note: `HTTP ${res.status} (handler crash on ${p.cls})` };
  }
  if (p.cls === 'sql-sleep' && res.ms > SLEEP_THRESHOLD_MS && res.status < 500) {
    return {
      ok: false,
      finding: true,
      note: `latency ${res.ms}ms > ${SLEEP_THRESHOLD_MS}ms — possible time-based SQLi`,
    };
  }
  if (isReflected(res.text, p) && (res.headers['content-type'] ?? '').includes('html')) {
    return { ok: false, finding: true, note: `payload reflected unescaped in HTML (${p.cls})` };
  }
  return { ok: true, note: `HTTP ${res.status}` };
}

export async function runInjection(
  h: SecurityHarness,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  const payloads = bodyPayloads();

  // Query-param injection on sampled GET routes.
  for (const r of h.sample.read.slice(0, 40)) {
    const path = resolvePath(r);
    for (const p of payloads) {
      const query: Record<string, string> = {};
      for (const qp of QUERY_PARAMS) query[qp] = p.value;
      const res = await h.api.base.request('GET', path, { headers: h.adminHeader, query });
      const { ok, note, finding } = evaluate(p, res);
      const caseId = `sec:inj:${p.cls}:query:${r.method} ${r.path}:${p.id}`;
      recorder.record(caseId, ok, { detail: note });
      if (finding) {
        findings.add({
          severity: p.cls === 'sql-sleep' ? 'high' : 'medium',
          category: 'security',
          module: moduleOf(r.path),
          title: `Injection probe effect: ${p.cls} on query`,
          evidence: `${caseId} -> ${note}`,
          expected: '4xx validation or safe handling, no crash/latency/reflection',
          actual: note,
          patch: '',
          prc_match: '',
        });
      }
    }
  }

  // Body-field injection on sampled write routes.
  for (const r of h.sample.write.slice(0, 40)) {
    const path = resolvePath(r);
    for (const p of payloads) {
      const body: Record<string, string> = {};
      for (const bf of BODY_FIELDS) body[bf] = p.value;
      const res = await h.api.base.request(r.method, path, { headers: h.adminHeader, body });
      const { ok, note, finding } = evaluate(p, res);
      const caseId = `sec:inj:${p.cls}:body:${r.method} ${r.path}:${p.id}`;
      recorder.record(caseId, ok, { detail: note });
      if (finding) {
        findings.add({
          severity: p.cls === 'sql-sleep' ? 'high' : 'medium',
          category: 'security',
          module: moduleOf(r.path),
          title: `Injection probe effect: ${p.cls} on body`,
          evidence: `${caseId} -> ${note}`,
          expected: '4xx validation or safe handling, no crash/latency/reflection',
          actual: note,
          patch: '',
          prc_match: '',
        });
      }
    }
  }

  // Header CRLF injection: a payload that tries to smuggle a response header.
  for (const r of h.sample.read.slice(0, 10)) {
    const path = resolvePath(r);
    const res = await h.api.base
      .request('GET', path, {
        headers: { ...h.adminHeader, 'x-request-id': `probe\r\nx-aitt09-smuggled: 1` },
      })
      .catch(
        (e: Error) => ({ status: 0, headers: {}, text: String(e.message), ms: 0 }) as ApiResponse,
      );
    const smuggled = (res.headers['x-aitt09-smuggled'] ?? '') === '1';
    const caseId = `sec:inj:header:crlf:${r.method} ${r.path}`;
    recorder.record(caseId, !smuggled, {
      detail: smuggled ? 'CRLF header smuggled into response' : `no smuggling (HTTP ${res.status})`,
    });
    if (smuggled) {
      findings.add({
        severity: 'high',
        category: 'security',
        module: moduleOf(r.path),
        title: 'HTTP response header CRLF injection',
        evidence: `${caseId} -> x-aitt09-smuggled reflected`,
        expected: 'CRLF in a request header value cannot add response headers',
        actual: 'smuggled header present in response',
        patch: '',
        prc_match: '',
      });
    }
  }

  // CSV / formula injection sweep of export routes.
  const exportRoutes = h.routes.filter(
    (r) => r.method === 'GET' && /(export|report|download|\.csv)/i.test(r.path),
  );
  recorder.coverage('export routes swept for formula cells', 0, exportRoutes.length);
  let swept = 0;
  for (const r of exportRoutes.slice(0, 25)) {
    const path = resolvePath(r);
    const res = await h.api.base.request('GET', path, { headers: h.adminHeader });
    const ct = res.headers['content-type'] ?? '';
    if (res.status !== 200 || !/csv|text\/plain|excel|spreadsheet/i.test(ct)) {
      continue;
    }
    swept++;
    const unsafe = unsafeFormulaCells(res.text);
    const caseId = `sec:inj:csv-formula:${r.path}`;
    recorder.record(caseId, unsafe.length === 0, {
      detail: unsafe.length ? `${unsafe.length} live formula cell(s)` : 'no live formula cells',
    });
    if (unsafe.length > 0) {
      findings.add({
        severity: 'medium',
        category: 'security',
        module: moduleOf(r.path),
        title: 'CSV export contains un-neutralised formula cells',
        evidence: `${caseId} -> e.g. ${unsafe[0]?.slice(0, 40) ?? ''}`,
        expected: 'formula lead characters neutralised in CSV export cells',
        actual: `${unsafe.length} cell(s) begin with = + - @`,
        patch: '',
        prc_match: '',
      });
    }
  }
  recorder.coverage('export CSV responses inspected', swept, exportRoutes.length);
}
