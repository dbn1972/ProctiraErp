/**
 * Statutory PR-A — authenticated proxy for statutory artifact downloads.
 * Asks the gateway for a fresh signed link (owner/manager check there), then
 * streams the file with its X-Artifact-Sha256. Same bounds as the catalogue
 * proxy (`fetchFromGateway`: timeout + size cap, body streamed).
 */
import { NextResponse } from 'next/server';
import { fetchFromGateway, ProxyError } from '@/lib/api/proxy-download';
import { getStatutoryDownloadPath } from '@/lib/api/statutory-reports';
import { readTextCapped } from '@/lib/api/upstream';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  if (!UUID.test(id)) {
    return NextResponse.json({ code: 'VALIDATION_ERROR', message: 'Invalid id' }, { status: 400 });
  }
  const path = await getStatutoryDownloadPath(id);
  if (!path) {
    return NextResponse.json(
      { code: 'NOT_FOUND', message: 'Report file not found' },
      { status: 404 },
    );
  }
  let upstream: Response;
  try {
    upstream = await fetchFromGateway(path);
  } catch (err) {
    if (err instanceof ProxyError) {
      return NextResponse.json({ code: err.code, message: err.message }, { status: err.status });
    }
    throw err;
  }
  if (!upstream.ok) {
    const body = await readTextCapped(upstream);
    return new NextResponse(body, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
    });
  }
  const sha = upstream.headers.get('x-artifact-sha256');
  return new NextResponse(upstream.body, {
    status: 200,
    headers: {
      'content-type': upstream.headers.get('content-type') ?? 'application/octet-stream',
      'content-disposition':
        upstream.headers.get('content-disposition') ?? `attachment; filename="statutory-${id}"`,
      'cache-control': 'private, no-store',
      ...(sha ? { 'x-artifact-sha256': sha } : {}),
    },
  });
}
