import { beforeEach, describe, expect, it, vi } from 'vitest';

const proxyToGateway = vi.fn(async (_o: unknown) => new Response('ok', { status: 200 }));
vi.mock('@/lib/api/proxy-download', () => ({ proxyToGateway: (o: unknown) => proxyToGateway(o) }));

import { GET } from './route';

const call = (kind: string, qs: string) =>
  GET(new Request(`http://web.test/api/staff/payroll-returns/${kind}?${qs}`), {
    params: Promise.resolve({ kind }),
  });

describe('payroll return download proxy (PR-B7)', () => {
  beforeEach(() => proxyToGateway.mockClear());

  it('forwards a known kind with only its own parameters and the label headers', async () => {
    const res = await call('epf-ecr', 'month=2026-10&staffId=x&evil=1');
    expect(res.status).toBe(200);
    expect(proxyToGateway).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/staff/payroll-returns/epf-ecr?month=2026-10',
        copyResponseHeaders: expect.arrayContaining([
          'x-proctira-format-status',
          'x-proctira-verification',
        ]),
      }),
    );
  });

  it('refuses unknown kinds and invalid periods without calling the gateway', async () => {
    expect((await call('payroll', 'month=2026-10')).status).toBe(404);
    expect((await call('epf-ecr', 'month=2026-10%2F..')).status).toBe(400);
    expect((await call('tds-quarterly', 'taxYear=2026-27')).status).toBe(400);
    expect(proxyToGateway).not.toHaveBeenCalled();
  });
});
