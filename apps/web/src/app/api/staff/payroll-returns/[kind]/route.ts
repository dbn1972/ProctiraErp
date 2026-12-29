/**
 * PR-B7: authenticated download proxy for GET /staff/payroll-returns/<kind>.
 *
 * Only the six return kinds and their own query parameters are forwarded (validated in
 * lib/payroll-returns.ts; the gateway and the staff package check roles and validate
 * again). The body is streamed with the timeout and size cap of proxy-download.ts, and the
 * format-status and CA-verification headers are passed through.
 */
import { NextResponse } from 'next/server';
import { proxyToGateway } from '@/lib/api/proxy-download';
import { isPayrollReturnKind, payrollReturnQuery } from '@/lib/payroll-returns';

export async function GET(
  request: Request,
  context: { params: Promise<{ kind: string }> },
): Promise<Response> {
  const { kind } = await context.params;
  if (!isPayrollReturnKind(kind)) {
    return NextResponse.json({ code: 'NOT_FOUND', message: 'Unknown return' }, { status: 404 });
  }
  const params = Object.fromEntries(new URL(request.url).searchParams);
  const query = payrollReturnQuery(kind, params);
  if (query === null) {
    return NextResponse.json(
      { code: 'VALIDATION_ERROR', message: 'Invalid or missing period' },
      { status: 400 },
    );
  }
  return proxyToGateway({
    path: `/staff/payroll-returns/${kind}?${query}`,
    copyResponseHeaders: [
      'content-type',
      'content-disposition',
      'content-length',
      'x-proctira-format-status',
      'x-proctira-verification',
    ],
  });
}
