/**
 * Node module-resolution hook: maps the apps/web `@/` path alias to
 * `$AITEST_WEB_SRC` so the web route guards can be imported as source in a
 * plain Node + tsx child process (vitest has no alias for another app).
 */
import { existsSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx', '.js'];

export async function resolve(specifier, context, nextResolve) {
  const src = process.env.AITEST_WEB_SRC;
  if (src && specifier.startsWith('@/')) {
    const base = `${src}/${specifier.slice(2)}`;
    for (const ext of EXTENSIONS) {
      const candidate = base + ext;
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return nextResolve(pathToFileURL(candidate).href, context);
      }
    }
  }
  return nextResolve(specifier, context);
}
