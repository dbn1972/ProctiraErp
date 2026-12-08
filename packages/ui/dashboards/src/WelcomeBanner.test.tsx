import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';

import { WelcomeBanner, greetingForHour } from './WelcomeBanner';

describe('greetingForHour()', () => {
  it.each([
    [0, 'Good evening'],
    [4, 'Good evening'],
    [5, 'Good morning'],
    [11, 'Good morning'],
    [12, 'Good afternoon'],
    [16, 'Good afternoon'],
    [17, 'Good evening'],
    [23, 'Good evening'],
  ])('returns %s for hour %s', (hour, expected) => {
    expect(greetingForHour(hour)).toBe(expected);
  });

  it('falls back to "Hello" for non-finite hours', () => {
    expect(greetingForHour(Number.NaN)).toBe('Hello');
  });
});

describe('<WelcomeBanner />', () => {
  it('renders the greeting + brand name + formatted date when loaded', () => {
    const now = new Date('2024-04-15T09:00:00Z');
    render(
      <WelcomeBanner
        userName="Aarav"
        brandName="ProctiraERP"
        now={now}
        attentionSummary={<span>3 approvals pending</span>}
        data-testid="banner"
      />,
    );

    const banner = screen.getByTestId('banner');
    expect(banner).toHaveAttribute('data-state', 'ready');
    expect(screen.getByTestId('welcome-banner-greeting').textContent).toMatch(/, Aarav$/);
    expect(screen.getByTestId('welcome-banner-subtitle').textContent).toBe(
      'Welcome back to ProctiraERP.',
    );
    expect(screen.getByTestId('welcome-banner-attention').textContent).toBe('3 approvals pending');
  });

  it('renders skeletons while loading', () => {
    render(<WelcomeBanner userName="Aarav" brandName="ProctiraERP" loading data-testid="banner" />);

    const banner = screen.getByTestId('banner');
    expect(banner).toHaveAttribute('data-state', 'loading');
    expect(banner).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByTestId('welcome-banner-greeting')).toBeNull();
  });

  it('does not render the subtitle when brandName is omitted (still safe to mount)', () => {
    render(<WelcomeBanner userName="Aarav" data-testid="banner" />);

    expect(screen.queryByTestId('welcome-banner-subtitle')).toBeNull();
    // Greeting still renders in the empty-state-style minimal banner.
    expect(screen.getByTestId('welcome-banner-greeting')).toBeInTheDocument();
  });

  it('PRC-L596: greets and dates in the tenant timezone and locale', () => {
    // 20:00 UTC on 30 Nov is 01:30 on 1 Dec in India (an hour before 05:00 = evening).
    render(
      <WelcomeBanner
        userName="Aarav"
        now={new Date('2026-11-30T20:00:00Z')}
        timeZone="Asia/Kolkata"
        locale="en-IN"
      />,
    );
    expect(screen.getByTestId('welcome-banner-greeting').textContent).toBe('Good evening, Aarav');
    expect(screen.getByTestId('welcome-banner-date').textContent).toBe('Tuesday, 1 December');
  });

  it('PRC-L596: uses the tenant hour, not the runtime hour', () => {
    // 04:00 UTC is 09:30 in India.
    render(
      <WelcomeBanner
        userName="Aarav"
        now={new Date('2026-12-01T04:00:00Z')}
        timeZone="Asia/Kolkata"
      />,
    );
    expect(screen.getByTestId('welcome-banner-greeting').textContent).toBe('Good morning, Aarav');
  });

  it('PRC-L596: without `now` the server render reads no clock (hydration-safe)', async () => {
    const { renderToString } = await import('react-dom/server');
    const html = renderToString(<WelcomeBanner userName="Aarav" timeZone="Asia/Kolkata" />);
    expect(html).toContain('Hello<!-- -->, <!-- -->Aarav');
    expect(html).not.toMatch(/Good (morning|afternoon|evening)/);
  });
});
