/**
 * @vitest-environment jsdom
 *
 * PRT-T08-3: text typed into the sign-in form before React hydrates it must survive
 * hydration. On a slow device (and in WebKit in the T8 browser matrix) the user, or the
 * browser's autofill, fills the server-rendered inputs while the JavaScript is still
 * loading. The form must submit what is in the fields, not an empty e-mail address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent } from '@testing-library/react';
import React from 'react';
import { renderToString } from 'react-dom/server';
import { hydrateRoot, type Root } from 'react-dom/client';

const signIn = vi.fn();

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/auth/auth-demo-mode-banner', () => ({
  AuthDemoModeBanner: () => null,
}));
vi.mock('@/components/auth/oauth-icon', () => ({ OAuthIcon: () => null }));
vi.mock('@/lib/auth', () => ({
  AUTH_ENDPOINTS: { KEYCLOAK: '/api/auth/keycloak' },
  OAUTH_PROVIDERS: [],
  getOAuthAuthorizeUrl: () => '#',
  sanitizeReturnTo: (v: string | null) => v ?? '/dashboard',
  signIn: (...args: unknown[]) => signIn(...args),
}));

import { LoginForm } from './login-form';

let container: HTMLDivElement;
let root: Root | undefined;

beforeEach(() => {
  signIn.mockReset();
  signIn.mockResolvedValue({ success: false, message: 'stop here' });
  container = document.createElement('div');
  container.innerHTML = renderToString(<LoginForm />);
  document.body.appendChild(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
});

function inputs() {
  return {
    email: container.querySelector<HTMLInputElement>('input#email')!,
    password: container.querySelector<HTMLInputElement>('input#password')!,
  };
}

async function hydrate() {
  await act(async () => {
    root = hydrateRoot(container, <LoginForm />);
  });
}

describe('LoginForm before hydration (PRT-T08-3)', () => {
  it('keeps an e-mail typed before hydration when the password is typed after it', async () => {
    // Typed while the JavaScript was still loading: no React listener saw it.
    inputs().email.value = 'early@example.test';
    await hydrate();
    fireEvent.change(inputs().password, { target: { value: 'typed-after' } });
    expect(inputs().email.value).toBe('early@example.test');
    await act(async () => {
      fireEvent.submit(inputs().email.closest('form')!);
    });
    expect(signIn).toHaveBeenCalledWith('early@example.test', 'typed-after');
  });

  it('submits both fields when both were filled before hydration', async () => {
    inputs().email.value = 'early@example.test';
    inputs().password.value = 'early-password';
    await hydrate();
    await act(async () => {
      fireEvent.submit(inputs().email.closest('form')!);
    });
    expect(signIn).toHaveBeenCalledWith('early@example.test', 'early-password');
  });

  it('still submits values typed after hydration', async () => {
    await hydrate();
    fireEvent.change(inputs().email, { target: { value: 'late@example.test' } });
    fireEvent.change(inputs().password, { target: { value: 'late-password' } });
    await act(async () => {
      fireEvent.submit(inputs().email.closest('form')!);
    });
    expect(signIn).toHaveBeenCalledWith('late@example.test', 'late-password');
  });
});
