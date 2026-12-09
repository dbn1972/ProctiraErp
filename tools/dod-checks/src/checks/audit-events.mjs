#!/usr/bin/env node
/**
 * Check 4 — Audit Event Emission on Writes.
 *
 * Charter §28 (Audit Trail) and §32 require every state-changing operation
 * (POST/PUT/PATCH/DELETE) to emit an audit event so platform admins can trace
 * "who changed what, when". This check looks at every Fastify route handler
 * for a write verb and verifies that the handler's own call graph reaches
 * audit-trail integration (calls into the audit service, kafka producer, or
 * domain-event bus). PRC-M410: findings stay warnings; making them errors is
 * a CI gate policy decision outside this check. The gateway's post-hoc
 * mutation audit (apps/api-gateway/src/mutation-audit.ts) is not visible here,
 * so a warning means "no domain-level audit on this handler's path".
 *
 * The audit service itself is exempt because it IS the audit system, and
 * the developer-portal service exposes only read-mostly metadata.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { CHECK_IDS } from '../lib/constants.mjs';
import { findFiles, isProductionTsFile, safeReadFile } from '../lib/fs-utils.mjs';
import { BACKEND_DIR, getBackendServiceName } from '../lib/paths.mjs';
import { Report, printReport } from '../lib/reporter.mjs';
import { getProject, loadSourceFile, loadSourceFiles } from '../lib/ts-ast.mjs';

const TITLE = 'Audit Event Emission on Writes (POST/PUT/PATCH/DELETE → audit)';

const AUDIT_EXEMPT_SERVICES = new Set(['audit', 'developer-portal']);

const WRITE_ROUTE_RE =
  /(?:fastify|app|router|server|instance)\.(?:post|put|patch|delete)\s*\(|\.route\s*\(\s*\{[^}]*method\s*:\s*['"](?:POST|PUT|PATCH|DELETE)/i;

// PRC-M410: evidence must be a call, matched on code with comments and string
// and regex-literal contents removed. A bare import, type name, comment,
// string, method/function declaration or type signature is not integration
// (see isCallSite). Known residuals: an overload signature ending in `;` still
// counts as a call, and a call in the `?` branch of a ternary followed by `:`
// is read as a declaration (worst case: an extra warning). This text match is
// per service file set and is only the fallback when ts-morph is absent; with
// ts-morph the check is per handler (perHandlerFindings).
const AUDIT_CALL_PATTERNS = [
  // Callee name contains "audit": recordAudit(…), auditMutation(…), audit(…).
  /(?<!function\s+)\b[\w$]*audit[\w$]*\s*\(/i,
  // Method call on an audit-named object: this.auditService.record(…).
  /\b[\w$]*audit[\w$]*\s*(?:\?\.|\.)\s*[\w$]+\s*\(/i,
  /\brecord(?:Change|Event)\s*\(/i,
  /\bemit(?:Audit|Domain)?Event\s*\(/i,
  /\bpublish(?:Audit|Domain)?Event\s*\(/i,
  /\b(?:eventProducer|kafkaProducer|outbox|domainEvents?)\s*(?:\?\.|\.)\s*[\w$]+\s*\(/i,
];

// Tokens after which a `/` starts a regex literal rather than a division.
const REGEX_PREFIX_CHARS = new Set('(,=:[!&|?{};+-*%<>~^'.split(''));
const REGEX_PREFIX_WORDS = new Set([
  'return',
  'typeof',
  'case',
  'do',
  'else',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'yield',
  'await',
]);

/** True when a `/` at this point of the emitted code begins a regex literal. */
function startsRegexLiteral(out) {
  let k = out.length - 1;
  while (k >= 0 && /\s/.test(out[k])) k--;
  if (k < 0) return true;
  const prev = out[k];
  if (REGEX_PREFIX_CHARS.has(prev)) return true;
  if (!/[\w$]/.test(prev)) return false;
  let start = k;
  while (start > 0 && /[\w$]/.test(out[start - 1])) start--;
  return REGEX_PREFIX_WORDS.has(out.slice(start, k + 1));
}

/**
 * Blank out comments and the contents of string/template/regex literals so
 * only code is matched. Template `${…}` expressions are dropped with the
 * literal; an audit call placed inside one is not counted. A regex literal is
 * scanned to its unescaped closing `/` (outside a `[...]` class) or to the end
 * of the line, so a quote or backtick inside it cannot hide later code.
 */
function stripCommentsAndStrings(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const next = text[i + 1];
    if (c === '/' && next === '/') {
      while (i < n && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      out += ' ';
      continue;
    }
    if (c === '/' && startsRegexLiteral(out)) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && text[j] !== '\n') {
        const ch = text[j];
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (inClass) {
          if (ch === ']') inClass = false;
        } else if (ch === '[') {
          inClass = true;
        } else if (ch === '/') {
          closed = true;
          break;
        }
        j++;
      }
      if (closed) {
        j++;
        while (j < n && /[a-z]/i.test(text[j])) j++;
      }
      out += '""';
      i = Math.min(j, n);
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      let j = i + 1;
      while (j < n && text[j] !== c) {
        if (text[j] === '\\') j++;
        else if (c !== '`' && text[j] === '\n') break;
        j++;
      }
      out += c + c;
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * True when the `(` ending a pattern match opens a call rather than a
 * declaration. After the balanced `)`, a `{` (function/method body) or `:`
 * (type signature) on the same line marks a declaration. An unbalanced `(`
 * is counted as a call.
 */
function isCallSite(code, openIdx) {
  let depth = 0;
  let k = openIdx;
  for (; k < code.length; k++) {
    if (code[k] === '(') depth++;
    else if (code[k] === ')') {
      depth--;
      if (depth === 0) break;
    }
  }
  if (k >= code.length) return true;
  k++;
  while (k < code.length && (code[k] === ' ' || code[k] === '\t')) k++;
  return code[k] !== '{' && code[k] !== ':';
}

function hasAuditIntegration(text) {
  const code = stripCommentsAndStrings(text);
  return AUDIT_CALL_PATTERNS.some((p) => {
    const re = new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g');
    for (const m of code.matchAll(re)) {
      if (isCallSite(code, m.index + m[0].length - 1)) return true;
    }
    return false;
  });
}

/** True when a callee expression (e.g. `this.auditService.record`) is an audit call. */
function isAuditCallee(calleeText) {
  const code = `${stripCommentsAndStrings(calleeText)}(`;
  return AUDIT_CALL_PATTERNS.some((p) => p.test(code));
}

// ---------------------------------------------------------------------------
// PRC-M410: per-handler call graph (ts-morph).
//
// For every write route registration (`app.post(…)`, `.route({ method })`)
// the handler body is walked for an audit call (same AUDIT_CALL_PATTERNS). A
// call that is not an audit call is followed by callee name into the
// functions/methods declared in the owning service's source files, up to
// MAX_CALL_DEPTH levels. Resolution is by name, not by type, so a reached
// method of the same name in another class of the package also counts (an
// over-approximation: it can miss a gap, never invent one). Receivers and
// method names of framework/builtin calls (reply.send, Array.map, …) are
// not followed. An audit hook registered in the route file
// (`addHook(…, auditFn)`) covers every write route in that file.
// ---------------------------------------------------------------------------

const WRITE_VERBS = new Set(['post', 'put', 'patch', 'delete']);
const ROUTER_NAMES = new Set(['fastify', 'app', 'router', 'server', 'instance']);
const MAX_CALL_DEPTH = 8;
const MAX_DECLS_PER_HANDLER = 2000;
const SKIP_RECEIVERS = new Set([
  'reply',
  'res',
  'console',
  'JSON',
  'Object',
  'Array',
  'Promise',
  'Math',
  'Number',
  'String',
  'Date',
]);
const SKIP_NAMES = new Set([
  'then',
  'catch',
  'finally',
  'map',
  'filter',
  'reduce',
  'forEach',
  'push',
  'includes',
  'some',
  'every',
  'find',
  'join',
  'split',
  'trim',
  'slice',
  'toString',
  'toISOString',
  'send',
  'code',
  'status',
  'header',
  'headers',
  'type',
]);

function lastIdentifier(expr, Node) {
  if (Node.isIdentifier(expr)) return expr.getText();
  if (Node.isPropertyAccessExpression(expr)) return expr.getName();
  return null;
}

/** Receiver root of a property chain (`reply` in `reply.code(201).send`). */
function receiverRoot(expr, Node) {
  let cur = expr;
  for (;;) {
    if (Node.isPropertyAccessExpression(cur)) cur = cur.getExpression();
    else if (Node.isCallExpression(cur)) cur = cur.getExpression();
    else break;
  }
  return Node.isIdentifier(cur) ? cur.getText() : null;
}

/** name → function-like declaration nodes across the service's source files. */
function indexDeclarations(sourceFiles, mod) {
  const { Node } = mod;
  /** @type {Map<string, unknown[]>} */
  const index = new Map();
  const add = (name, node) => {
    if (!name) return;
    if (!index.has(name)) index.set(name, []);
    index.get(name).push(node);
  };
  const isFn = (n) => n && (Node.isArrowFunction(n) || Node.isFunctionExpression(n));
  for (const sf of sourceFiles) {
    sf.forEachDescendant((node) => {
      if (Node.isFunctionDeclaration(node) || Node.isMethodDeclaration(node)) {
        if (node.getBody?.()) add(node.getName?.(), node);
      } else if (
        Node.isVariableDeclaration(node) ||
        Node.isPropertyDeclaration(node) ||
        Node.isPropertyAssignment(node)
      ) {
        const init = node.getInitializer?.();
        if (isFn(init)) add(node.getName?.(), init);
      }
    });
  }
  return index;
}

/** True when `root` (handler or declaration) reaches an audit call. */
function reachesAudit(root, index, mod, positive) {
  const { Node, SyntaxKind } = mod;
  const visited = new Set();
  let frontier = [root];
  for (let depth = 0; depth <= MAX_CALL_DEPTH && frontier.length > 0; depth++) {
    const next = [];
    for (const node of frontier) {
      if (visited.has(node)) continue;
      visited.add(node);
      if (positive.has(node)) return true;
      if (visited.size > MAX_DECLS_PER_HANDLER) return false;
      for (const call of node.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const callee = call.getExpression();
        if (isAuditCallee(callee.getText())) {
          positive.add(root);
          return true;
        }
        const name = lastIdentifier(callee, Node);
        if (!name || SKIP_NAMES.has(name)) continue;
        if (SKIP_RECEIVERS.has(receiverRoot(callee, Node) ?? '')) continue;
        for (const decl of index.get(name) ?? []) if (!visited.has(decl)) next.push(decl);
      }
    }
    frontier = next;
  }
  return false;
}

/** Resolve a handler argument to the node whose body is walked. */
function resolveHandler(arg, index, mod) {
  const { Node } = mod;
  if (!arg) return [];
  if (Node.isArrowFunction(arg) || Node.isFunctionExpression(arg)) return [arg];
  if (Node.isObjectLiteralExpression(arg)) {
    const prop = arg.getProperty('handler');
    if (!prop) return [];
    if (Node.isMethodDeclaration(prop)) return [prop];
    if (Node.isPropertyAssignment(prop)) return resolveHandler(prop.getInitializer(), index, mod);
    if (Node.isShorthandPropertyAssignment(prop)) return index.get(prop.getName()) ?? [];
    return [];
  }
  if (Node.isCallExpression(arg)) return [arg]; // wrapper(handler) — walk the wrapper call
  const name = lastIdentifier(arg, Node);
  return name ? (index.get(name) ?? []) : [];
}

/** Route path for messages: literal value, or the source text of a template. */
function routePathText(node, Node) {
  if (!node) return '(dynamic)';
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
    return node.getLiteralValue();
  }
  const text = node.getText().replace(/^`|`$/g, '');
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
}

/** Write route registrations in one route file: `{ call, verb, path, handlers }`. */
function writeRoutes(sourceFile, index, mod) {
  const { Node, SyntaxKind } = mod;
  const out = [];
  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const expr = call.getExpression();
    if (!Node.isPropertyAccessExpression(expr)) continue;
    const method = expr.getName();
    const receiver = lastIdentifier(expr.getExpression(), Node);
    const args = call.getArguments();
    if (WRITE_VERBS.has(method.toLowerCase()) && ROUTER_NAMES.has(receiver ?? '')) {
      const path = routePathText(args[0], Node);
      // Last argument is the handler; `app.post(path, { handler })` also works.
      const last = args[args.length - 1];
      const handlers = args.length > 1 ? resolveHandler(last, index, mod) : [];
      out.push({ call, verb: method.toUpperCase(), path, handlers });
      continue;
    }
    if (method === 'route' && Node.isObjectLiteralExpression(args[0])) {
      const methodProp = args[0].getProperty('method');
      const methodText = methodProp?.getText?.() ?? '';
      const verb = /\b(POST|PUT|PATCH|DELETE)\b/i.exec(methodText)?.[1];
      if (!verb) continue;
      const urlProp = args[0].getProperty('url') ?? args[0].getProperty('path');
      const urlInit =
        urlProp && Node.isPropertyAssignment(urlProp) ? urlProp.getInitializer() : null;
      const path = routePathText(urlInit, Node);
      out.push({
        call,
        verb: verb.toUpperCase(),
        path,
        handlers: resolveHandler(args[0], index, mod),
      });
    }
  }
  return out;
}

/** True when the route file registers a hook whose function reaches audit. */
function fileHasAuditHook(sourceFile, index, mod, positive) {
  const { Node, SyntaxKind } = mod;
  for (const call of sourceFile.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const expr = call.getExpression();
    if (!Node.isPropertyAccessExpression(expr) || expr.getName() !== 'addHook') continue;
    for (const arg of call.getArguments().slice(1)) {
      for (const h of resolveHandler(arg, index, mod)) {
        if (reachesAudit(h, index, mod, positive)) return true;
      }
    }
  }
  return false;
}

/**
 * Per-handler analysis. Returns `null` when ts-morph is unavailable (the
 * caller falls back to the file-level text check).
 */
async function perHandlerFindings({ file, serviceFiles }) {
  const ctx = await getProject();
  if (!ctx) return null;
  const { mod } = ctx;
  const routeSf = await loadSourceFile(file);
  if (!routeSf) return null;
  const sources = (await loadSourceFiles(serviceFiles)) ?? [];
  if (!sources.includes(routeSf)) sources.push(routeSf);
  const index = indexDeclarations(sources, mod);
  const positive = new Set();
  if (fileHasAuditHook(routeSf, index, mod, positive)) return [];
  const findings = [];
  for (const route of writeRoutes(routeSf, index, mod)) {
    const audited = route.handlers.some((h) => reachesAudit(h, index, mod, positive));
    if (!audited) {
      findings.push({
        line: route.call.getStartLineNumber(),
        verb: route.verb,
        path: route.path,
        resolved: route.handlers.length > 0,
      });
    }
  }
  return findings;
}

/**
 * @param {{ backendDir?: string }} [opts] backendDir overrides the scanned
 *   packages/backend root (used by fixture tests).
 */
export async function runAuditEventsCheck({ backendDir = BACKEND_DIR } = {}) {
  const report = new Report(CHECK_IDS.AUDIT_EVENTS, TITLE);
  const routeFiles = await findFiles(backendDir, (name) => {
    if (!isProductionTsFile(name)) return false;
    return name.includes('route');
  });
  report.filesScanned = routeFiles.length;

  /** @type {Map<string, string[]>} */
  const serviceFilesCache = new Map();
  async function serviceFiles(serviceName) {
    if (serviceFilesCache.has(serviceName)) return serviceFilesCache.get(serviceName);
    const dir = resolve(backendDir, serviceName, 'src');
    const files = await findFiles(dir, (n) => n.endsWith('.ts') && !n.endsWith('.test.ts'));
    serviceFilesCache.set(serviceName, files);
    return files;
  }

  // Cache the union of service-side text per service so we only read each
  // service tree once.
  /** @type {Map<string, string>} */
  const serviceTextCache = new Map();
  async function readServiceText(serviceName) {
    if (serviceTextCache.has(serviceName)) return serviceTextCache.get(serviceName);
    const files = await serviceFiles(serviceName);
    let combined = '';
    for (const f of files) combined += '\n' + (await safeReadFile(f));
    serviceTextCache.set(serviceName, combined);
    return combined;
  }

  for (const file of routeFiles) {
    const ownerService = getBackendServiceName(file, backendDir);
    if (AUDIT_EXEMPT_SERVICES.has(ownerService)) continue;

    const routeText = await safeReadFile(file);
    if (!WRITE_ROUTE_RE.test(routeText)) continue;

    // PRC-M410: per-handler call graph when ts-morph is available (required
    // under CI); the file-level text check below is the announced fallback.
    const handlerFindings = await perHandlerFindings({
      file,
      serviceFiles: await serviceFiles(ownerService),
    });
    if (handlerFindings) {
      for (const h of handlerFindings) {
        report.addWarning(
          file,
          `Write route ${h.verb} ${h.path} in service "${ownerService}" reaches no audit-trail emission from its handler${h.resolved ? '' : ' (handler not resolved)'} (per-handler call graph, PRC-M410).`,
          {
            line: h.line,
            suggestion:
              'Record an audit event (or emit a domain event) on the code path this handler runs so the write is traceable.',
            ruleRef: 'Charter §28 + §32',
          },
        );
      }
      continue;
    }

    if (hasAuditIntegration(routeText)) continue;

    const serviceText = await readServiceText(ownerService);
    if (hasAuditIntegration(serviceText)) continue;

    // Find the first write route line so the warning points at it.
    const firstHit = WRITE_ROUTE_RE.exec(routeText);
    const line = firstHit ? routeText.slice(0, firstHit.index).split('\n').length : null;

    report.addWarning(
      file,
      `Service "${ownerService}" defines write routes but no audit-trail emission was detected in routes or services.`,
      {
        line,
        suggestion:
          'Inject the audit service or emit a domain event in the corresponding service handler so writes are traceable.',
        ruleRef: 'Charter §28 + §32',
      },
    );
  }

  return report.finish();
}

const isMain = import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href;
if (isMain) {
  const report = await runAuditEventsCheck();
  printReport(report);
  process.exit(report.errorCount > 0 ? 1 : 0);
}
