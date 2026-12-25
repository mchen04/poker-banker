import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLI_COMMANDS } from '../src/cli/commands';
import { checkCoverage } from '../scripts/check-coverage';
import { DOC_TARGETS } from '../scripts/generate-docs';

// Intent (POB-32 / POB-25): every server route, shared op, and client screen API call maps to a CLI command, and generated docs never drift.
describe('CLI AST coverage and generated docs', () => {
  it('verifies every route in app.ts, auth.ts, chat/http.ts, every op, and every client API call maps to a CLI command', () => {
    const report = checkCoverage();
    expect(report.errors).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.opCount).toBe(36);
    expect(report.commandCount).toBe(51);
    expect(report.serverRoutes.length).toBeGreaterThanOrEqual(41);
    expect(report.clientCalls.length).toBeGreaterThanOrEqual(30);
    expect(report.allowlist).toHaveLength(3);
  });

  it('fails checkCoverage when any mapped command is removed (break-tests)', () => {
    for (const [removed, expected] of [
      ['sessions close', '/api/sessions/:id/close'],
      ['auth login', '/api/auth/login'],
      ['ask send', '/api/chat/stream'],
      ['viewer get', '/api/view/:token'],
      ['entries list', 'entries.list'],
    ] as const) {
      const broken = checkCoverage(CLI_COMMANDS.filter(c => c.id !== removed));
      expect(broken.ok, removed).toBe(false);
      expect(broken.errors.some(e => e.includes(expected)), `${removed}: ${broken.errors.join('; ')}`).toBe(true);
    }
  });

  it('rejects drift between the live registry and docs/cli.md or docs/capabilities.md', () => {
    for (const target of DOC_TARGETS) {
      const expected = target.render();
      expect(readFileSync(target.path, 'utf8'), `${target.path} drifted; run pnpm docs:generate`).toBe(expected);
      expect(`${expected}\ndrift`).not.toBe(expected);
    }
  });
});
