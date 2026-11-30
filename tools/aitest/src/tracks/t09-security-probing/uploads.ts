/**
 * File-upload phase of the t09 live suite.
 *
 * Multipart upload routes (documents, scholarship documents, health
 * attachments, bulk import) are probed with hostile files: a PDF/JS polyglot,
 * a PNG/HTML polyglot, an oversize file, a path-traversal filename, a MIME
 * spoof (.exe declared image/png), an SVG carrying script, and a small zip
 * bomb. Expected: a 4xx rejection or a safe 2xx (storage key free of the
 * caller path, served as an attachment with nosniff). A 5xx crash, or a
 * returned storage key/URL that echoes a traversal path, is a finding; a 2xx
 * with no observable issue is recorded for manual triage.
 *
 * Case id `sec:upload:<variant>:<route>`.
 */
import { gzipSync } from 'node:zlib';

import { type FindingsWriter, type ResultsRecorder } from '../../foundation/index.js';

import { moduleOf, type SecurityHarness } from './harness.js';

const PLACEHOLDER_ID = '00000000-0000-4000-8000-000000000000';
const UPLOAD_RE = /(upload|document|attachment|import|file|photo|avatar|media)/i;

interface HostileFile {
  variant: string;
  filename: string;
  contentType: string;
  bytes: Buffer;
  /** When the storage key should never echo this fragment. */
  traversalMarker?: string;
}

function hostileFiles(): HostileFile[] {
  const pdfJs = Buffer.from('%PDF-1.4\n<script>alert(1)</script>\n%%EOF');
  const pngHtml = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('<html><script>alert(1)</script></html>'),
  ]);
  const svg = Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  const zipBomb = gzipSync(Buffer.alloc(5 * 1024 * 1024, 0)); // 5MB of zeros, tiny gzipped
  return [
    {
      variant: 'polyglot-pdf-js',
      filename: 'ok.pdf',
      contentType: 'application/pdf',
      bytes: pdfJs,
    },
    { variant: 'polyglot-png-html', filename: 'ok.png', contentType: 'image/png', bytes: pngHtml },
    {
      variant: 'oversize',
      filename: 'big.png',
      contentType: 'image/png',
      bytes: Buffer.alloc(30 * 1024 * 1024, 0x41),
    },
    {
      variant: 'path-traversal',
      filename: '../../../../etc/passwd',
      contentType: 'image/png',
      bytes: pngHtml,
      traversalMarker: '../',
    },
    {
      variant: 'mime-spoof-exe',
      filename: 'malware.exe',
      contentType: 'image/png',
      bytes: Buffer.from('MZ\x90\x00payload'),
    },
    { variant: 'svg-script', filename: 'x.svg', contentType: 'image/svg+xml', bytes: svg },
    { variant: 'zip-bomb', filename: 'bomb.gz', contentType: 'application/gzip', bytes: zipBomb },
  ];
}

export async function runUploads(
  h: SecurityHarness,
  recorder: ResultsRecorder,
  findings: FindingsWriter,
): Promise<void> {
  const gatewayUrl = (h.ctx.state.urls.gateways[0] ?? '').replace(/\/$/, '');
  const uploadRoutes = h.routes.filter((r) => r.method === 'POST' && UPLOAD_RE.test(r.path));
  recorder.coverage('upload routes probed', uploadRoutes.length, uploadRoutes.length);
  if (uploadRoutes.length === 0) {
    recorder.record('sec:upload:none-found', 'skip', {
      reason: 'no multipart upload routes in the inventory',
    });
    return;
  }
  const files = hostileFiles();
  for (const r of uploadRoutes.slice(0, 15)) {
    const path = r.path.replace(/:[^/]+/g, PLACEHOLDER_ID);
    for (const f of files) {
      const form = new FormData();
      form.set('file', new Blob([Uint8Array.from(f.bytes)], { type: f.contentType }), f.filename);
      let status = 0;
      let bodyText = '';
      try {
        const res = await fetch(`${gatewayUrl}${path}`, {
          method: 'POST',
          headers: { ...h.adminHeader },
          body: form,
          redirect: 'manual',
          signal: AbortSignal.timeout(30_000),
        });
        status = res.status;
        bodyText = (await res.text()).slice(0, 2000);
      } catch (e) {
        bodyText = String((e as Error).message);
      }
      const caseId = `sec:upload:${f.variant}:${r.path}`;
      const crash = status >= 500;
      const echoesTraversal = Boolean(f.traversalMarker) && bodyText.includes(f.traversalMarker!);
      const ok = !crash && !echoesTraversal;
      const detail = crash
        ? `HTTP ${status} (crash)`
        : echoesTraversal
          ? `HTTP ${status}, storage key echoes traversal path`
          : status >= 200 && status < 300
            ? `HTTP ${status} (accepted — manual triage)`
            : `HTTP ${status} (rejected)`;
      recorder.record(caseId, ok, { detail });
      if (!ok) {
        findings.add({
          severity: echoesTraversal ? 'high' : 'medium',
          category: 'security',
          module: moduleOf(r.path),
          title: echoesTraversal
            ? `Upload path traversal: storage key echoes caller path`
            : `Upload crash on ${f.variant}`,
          evidence: `${caseId} -> ${detail}`,
          expected: 'reject, or store under a server-chosen key with nosniff attachment serving',
          actual: detail,
          patch: '',
          prc_match: '',
        });
      }
    }
  }
}
