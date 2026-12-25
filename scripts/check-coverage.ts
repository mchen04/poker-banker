import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import { CLI_COMMANDS, type CliCommandSpec } from '../src/cli/commands.js';
import { OP_LIST } from '../src/server/ops/index.js';

export type ServerRoute = { method: string; path: string; file: string; line: number };
export type ClientApiCall = { method: string; path: string; file: string; line: number };
export type AllowlistEntry = { surface: string; scope: string; reason: string };

export const CLIENT_ONLY_ALLOWLIST: readonly AllowlistEntry[] = [
  { surface: 'src/client/views/PhotoCashout.tsx', scope: 'Local chip-stack photo detector', reason: 'Runs on-device camera/image counting only; confirmed counts submit POST /api/sessions/:id/entries (entries add --kind cash_out).' },
  { surface: 'src/client/views/PlayerReport.tsx, Navigation.tsx, Session.tsx', scope: 'View-only UI controls', reason: 'Total/Per hour/BB toggles, tab navigation, search boxes, filter UI state, and clipboard link copy save nothing to the server.' },
  { surface: 'src/client/data.ts, pwa.ts', scope: 'Local offline draft/outbox & PWA shell', reason: 'Browser IndexedDB drafts, outbox review, and PWA update holds stay on-device; queued writes hit covered /api/* endpoints.' },
];

const HTTP_METHODS = new Set(['get', 'post', 'patch', 'put', 'delete']);
export const normalizeRoute = (raw: string): string => raw.split('?')[0]!.replace(/:[^/]+/g, ':param').replace(/\/+$/, '') || '/';
const lineOf = (source: ts.SourceFile, node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;

export function extractServerRoutes(): ServerRoute[] {
  const targets = [
    { file: 'src/server/app.ts', prefix: '', objects: new Set(['app']) },
    { file: 'src/server/auth.ts', prefix: '/api/auth', objects: new Set(['router']) },
    { file: 'src/server/chat/http.ts', prefix: '', objects: new Set(['app']) },
  ];
  const seen = new Set<string>(), routes: ServerRoute[] = [];
  for (const target of targets) {
    const source = ts.createSourceFile(target.file, readFileSync(target.file, 'utf8'), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text.toLowerCase(), arg0 = node.arguments[0];
        if (target.objects.has(node.expression.expression.getText(source)) && HTTP_METHODS.has(method) && arg0 && ts.isStringLiteralLike(arg0)) {
          const full = `${target.prefix}${arg0.text}`, key = `${method.toUpperCase()} ${normalizeRoute(full)}`;
          if (full.startsWith('/api/') && !seen.has(key)) { seen.add(key); routes.push({ method: method.toUpperCase(), path: full, file: target.file, line: lineOf(source, node) }); }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return routes;
}

function collectStateUnions(source: ts.SourceFile): Map<string, string[]> {
  const unions = new Map<string, string[]>();
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name) && node.initializer && ts.isCallExpression(node.initializer) && node.initializer.expression.getText(source) === 'useState') {
      const first = node.name.elements[0], typeArg = node.initializer.typeArguments?.[0];
      if (first && ts.isBindingElement(first) && ts.isIdentifier(first.name) && typeArg && ts.isUnionTypeNode(typeArg)) {
        const vals = typeArg.types.flatMap(t => ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? [t.literal.text] : []);
        if (vals.length) unions.set(first.name.text, vals);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return unions;
}

function isQuerySuffixExpr(node: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(node)) return isQuerySuffixExpr(node.expression);
  if (ts.isStringLiteralLike(node)) return node.text === '' || node.text.startsWith('?') || node.text.startsWith('&');
  if (ts.isTemplateExpression(node)) return node.head.text.startsWith('?') || node.head.text.startsWith('&');
  return ts.isConditionalExpression(node) && isQuerySuffixExpr(node.whenTrue) && isQuerySuffixExpr(node.whenFalse);
}

function expandPathExpr(node: ts.Expression, source: ts.SourceFile, locals: Map<string, ts.Expression>, unions: Map<string, string[]>, depth = 0): string[] {
  if (depth > 4) return [];
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return expandPathExpr(node.expression, source, locals, unions, depth + 1);
  if (ts.isConditionalExpression(node)) return [...expandPathExpr(node.whenTrue, source, locals, unions, depth + 1), ...expandPathExpr(node.whenFalse, source, locals, unions, depth + 1)];
  if (ts.isStringLiteralLike(node)) return node.text.startsWith('/api/') && node.text !== '/api/' ? [node.text] : [];
  if (ts.isTemplateExpression(node)) {
    if (!node.head.text.startsWith('/api/')) return [];
    let paths = [node.head.text];
    for (const span of node.templateSpans) {
      if (paths.some(p => p.includes('?')) || isQuerySuffixExpr(span.expression)) { paths = paths.map(p => p.split('?')[0]!); break; }
      const replacements = (ts.isIdentifier(span.expression) ? unions.get(span.expression.text) : undefined) ?? [':param'];
      paths = paths.flatMap(p => replacements.map(r => `${p}${r}${span.literal.text}`));
    }
    return paths.map(p => p.split('?')[0]!).filter(p => p.startsWith('/api/') && p !== '/api/');
  }
  if (ts.isIdentifier(node)) { const bound = locals.get(node.text); return bound ? expandPathExpr(bound, source, locals, unions, depth + 1) : []; }
  return [];
}

const literalMethod = (node: ts.Expression | undefined, fallback: string) =>
  node && ts.isStringLiteralLike(node) && HTTP_METHODS.has(node.text.toLowerCase()) ? node.text.toUpperCase() : fallback;

function propExpr(obj: ts.ObjectLiteralExpression, source: ts.SourceFile, name: string): ts.Expression | undefined {
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name.getText(source) === name) return prop.initializer;
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === name) return prop.name;
  }
  return undefined;
}

export function extractClientApiCalls(): ClientApiCall[] {
  const root = 'src/client', calls: ClientApiCall[] = [], seen = new Set<string>();
  const record = (method: string, path: string, file: string, line: number) => {
    const norm = normalizeRoute(path), key = `${method} ${norm} ${file}`;
    if (!seen.has(key)) { seen.add(key); calls.push({ method, path: norm, file, line }); }
  };
  for (const rel of readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(f => /\.tsx?$/.test(f)).sort()) {
    const file = join(root, rel);
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const unions = collectStateUnions(source), locals = new Map<string, ts.Expression>(), coveredNodes = new Set<ts.Node>();
    const capture = (expr: ts.Expression | undefined, method: string, anchor: ts.Node) => {
      if (!expr) return;
      for (const p of expandPathExpr(expr, source, locals, unions)) { record(method, p, file, lineOf(source, anchor)); coveredNodes.add(expr); }
    };
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && expandPathExpr(node.initializer, source, locals, unions).length) locals.set(node.name.text, node.initializer);
      if (ts.isCallExpression(node)) {
        const callee = node.expression.getText(source), [a0, a1, a2] = node.arguments;
        if (callee === 'api' || callee.endsWith('.api') || callee === 'http') capture(a0, literalMethod(a1, 'GET'), node);
        else if (callee === 'mutate' || callee === 'draft.submit') capture(a0, literalMethod(a2, 'POST'), node);
        else if ((callee === 'draft.queue' || callee === 'enqueue') && a0 && ts.isObjectLiteralExpression(a0)) capture(propExpr(a0, source, 'path'), literalMethod(propExpr(a0, source, 'method'), 'POST'), node);
        else if (callee === 'offerUndo' && a1 && ts.isObjectLiteralExpression(a1)) capture(propExpr(a1, source, 'path'), 'POST', node);
      } else if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'undo' && ts.isObjectLiteralExpression(node.initializer)) {
        capture(propExpr(node.initializer, source, 'path'), 'POST', node);
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    const scanStray = (node: ts.Node) => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) && !coveredNodes.has(node)) {
        for (const p of expandPathExpr(node, source, locals, unions)) {
          const norm = normalizeRoute(p);
          if (!calls.some(c => c.file === file && c.path === norm)) record('ANY', norm, file, lineOf(source, node));
        }
      }
      ts.forEachChild(node, scanStray);
    };
    scanStray(source);
  }
  return calls;
}

export type CoverageReport = { ok: boolean; errors: string[]; serverRoutes: ServerRoute[]; clientCalls: ClientApiCall[]; opCount: number; commandCount: number; allowlist: readonly AllowlistEntry[] };

export function checkCoverage(commands: readonly CliCommandSpec[] = CLI_COMMANDS): CoverageReport {
  const errors: string[] = [], serverRoutes = extractServerRoutes(), clientCalls = extractClientApiCalls();
  const cmdById = new Map<string, CliCommandSpec>(), cmdByOp = new Map<string, CliCommandSpec>(), routeToCommands = new Map<string, string[]>();
  for (const cmd of commands) {
    if (cmdById.has(cmd.id)) errors.push(`Duplicate CLI command "${cmd.id}"`);
    cmdById.set(cmd.id, cmd);
    if (cmd.opName) cmdByOp.set(cmd.opName, cmd);
    for (const ref of cmd.routes) {
      const key = `${ref.method} ${normalizeRoute(ref.path)}`;
      routeToCommands.set(key, [...(routeToCommands.get(key) ?? []), cmd.id]);
    }
  }
  for (const op of OP_LIST) {
    const cmd = cmdByOp.get(op.name);
    if (!cmd) errors.push(`Missing CLI command for registered op "${op.name}" (${op.cli.path.join(' ')})`);
    else if (cmd.id !== op.cli.path.join(' ')) errors.push(`CLI path mismatch for op "${op.name}": expected "${op.cli.path.join(' ')}", got "${cmd.id}"`);
  }
  const serverKeys = new Set<string>();
  for (const route of serverRoutes) {
    const key = `${route.method} ${normalizeRoute(route.path)}`;
    serverKeys.add(key);
    if (key !== 'POST /api/ops/:param' && !routeToCommands.has(key)) errors.push(`Uncovered server route ${route.method} ${route.path} (${route.file}:${route.line})`);
  }
  for (const call of clientCalls) {
    const covered = call.method === 'ANY' ? [...routeToCommands.keys()].some(k => k.endsWith(` ${call.path}`)) : routeToCommands.has(`${call.method} ${call.path}`);
    if (!covered) errors.push(`Uncovered client API call ${call.method} ${call.path} (${call.file}:${call.line})`);
  }
  for (const [key, ids] of routeToCommands) {
    if (key.startsWith('POST /api/ops/')) { if (!serverKeys.has('POST /api/ops/:param')) errors.push(`Missing /api/ops/:op dispatcher for ${ids.join(', ')}`); }
    else if (!serverKeys.has(key)) errors.push(`Stale CLI route mapping ${key} on ${ids.join(', ')}`);
  }
  return { ok: errors.length === 0, errors, serverRoutes, clientCalls, opCount: OP_LIST.length, commandCount: commands.length, allowlist: CLIENT_ONLY_ALLOWLIST };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const report = checkCoverage();
  if (!report.ok) { for (const err of report.errors) console.error(`FAIL: ${err}`); process.exit(1); }
  console.log(`Coverage OK: ${report.serverRoutes.length} server routes, ${report.opCount} ops, ${report.clientCalls.length} client API calls -> ${report.commandCount} CLI commands (${report.allowlist.length} client-only allowlist entries).`);
}
