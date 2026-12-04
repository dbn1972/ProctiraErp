/**
 * E2E-N4: forms stuck on "Creating…" / not navigating after a save on UAT.
 *
 * The browser bundle uses Next's vendored react-dom (next/dist/compiled/react-dom,
 * 19.2.0-canary-0bdb9206-20250818 in next@15.5.29). Its pingSuspendedRoot drops a ping
 * that arrives synchronously during the render phase while the root is "suspended with
 * delay", so a transition (router.refresh()/router.push() after a server action) can stay
 * suspended forever although every RSC chunk has arrived (react/react#37805). Upstream
 * fixed it in react/react#36134 (React 19.3); the 19.2.x backport (#38013) is not
 * released, so tools/patches/next@15.5.29.patch applies the same one-line change.
 *
 * The behaviour test is the upstream regression scenario
 * (ReactSuspenseWithNoopRenderer-test "pinging synchronously within the render phase")
 * on the vendored client build. The source check covers every vendored react-dom build,
 * including the production one the web image ships.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const nextDir = path.dirname(require.resolve('next/package.json'));

type ReactLike = {
  Suspense: unknown;
  startTransition: (fn: () => void) => void;
  createElement: (type: unknown, props?: unknown, ...children: unknown[]) => unknown;
};
type ReactDomClient = {
  createRoot: (el: Element) => { render: (node: unknown) => void; unmount: () => void };
};

const VENDORED_BUILDS = [
  'react-dom/cjs/react-dom-client.development.js',
  'react-dom/cjs/react-dom-client.production.js',
  'react-dom/cjs/react-dom-profiling.development.js',
  'react-dom/cjs/react-dom-profiling.profiling.js',
  'react-dom-experimental/cjs/react-dom-client.development.js',
  'react-dom-experimental/cjs/react-dom-client.production.js',
  'react-dom-experimental/cjs/react-dom-profiling.development.js',
  'react-dom-experimental/cjs/react-dom-profiling.profiling.js',
  'react-dom-experimental/cjs/react-dom-unstable_testing.development.js',
  'react-dom-experimental/cjs/react-dom-unstable_testing.production.js',
];

/** The pingSuspendedRoot body, up to the ensureRootIsScheduled call. */
function pingSuspendedRootSource(file: string): string {
  const src = readFileSync(path.join(nextDir, 'dist/compiled', file), 'utf8');
  const start = src.indexOf('function pingSuspendedRoot(');
  expect(start, `${file}: pingSuspendedRoot`).toBeGreaterThan(-1);
  const end = src.indexOf('ensureRootIsScheduled(root)', start);
  return src.slice(start, end);
}

describe('vendored react-dom: render-phase ping (E2E-N4)', () => {
  let previousActEnv: unknown;
  beforeAll(() => {
    // Real scheduling, as in the browser (no act() queue).
    previousActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown })
      .IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = false;
  });
  afterAll(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT =
      previousActEnv;
  });

  it('commits a transition whose thenable pings synchronously during render', async () => {
    const React = require('next/dist/compiled/react') as ReactLike;
    const { createRoot } = require('next/dist/compiled/react-dom/client') as ReactDomClient;
    const h = React.createElement;
    const thenable = {
      status: 'pending' as 'pending' | 'fulfilled',
      then(resolve: () => void) {
        // Like a resolved_model Flight chunk: initialises and pings inside then().
        thenable.status = 'fulfilled';
        resolve();
      },
    };
    function PingsSynchronously() {
      if (thenable.status !== 'fulfilled') throw thenable;
      return h('span', null, 'new');
    }
    function App({ show }: { show: boolean }) {
      // An already-visible boundary makes the transition "suspend with delay".
      return h(
        React.Suspense,
        { fallback: h('i', null, 'loading') },
        show ? h(PingsSynchronously) : h('b', null, 'old'),
      );
    }
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    try {
      root.render(h(App, { show: false }));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(el.innerHTML).toBe('<b>old</b>');
      React.startTransition(() => root.render(h(App, { show: true })));
      await new Promise((resolve) => setTimeout(resolve, 300));
      // Unpatched: the dropped ping leaves the lane suspended and "<b>old</b>" stays.
      expect(el.innerHTML).toBe('<span>new</span>');
    } finally {
      root.unmount();
      el.remove();
    }
  });

  it.each(VENDORED_BUILDS)('%s records a render-phase ping (react/react#36134)', (file) => {
    const body = pingSuspendedRootSource(file).replace(/\s+/g, ' ');
    // The restart branch must not be a bare `&&`: in the render phase it has to fall
    // through to recording the ping in workInProgressRootPingedLanes.
    expect(body).not.toMatch(
      /\(executionContext & (2|RenderContext)\) === NoContext && prepareFreshStack\(root, 0\)/,
    );
    expect(body).not.toMatch(/0 === \(executionContext & 2\) && prepareFreshStack\(root, 0\)/);
    expect(body.match(/workInProgressRootPingedLanes \|= pingedLanes/g)?.length).toBe(2);
  });
});
