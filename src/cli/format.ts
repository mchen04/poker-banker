import { formatMoney } from '../domain/money.js';
import type { CliCommandSpec } from './commands.js';

const fmt = (minor: string, currency: string) => { try { return formatMoney(BigInt(minor), currency); } catch { return minor; } };

export function formatOutput(cmd: CliCommandSpec, data: unknown, asJson: boolean): string {
  if (asJson) return JSON.stringify(data, null, 2);
  if (data === null || typeof data !== 'object') return String(data);
  const obj = data as Record<string, unknown>;
  if (obj.dry_run === true) {
    const label = String(obj.op ?? obj.command ?? cmd.id);
    if (Array.isArray(obj.actions)) return `Dry run: ${label} would run ${obj.actions.length} compensating action(s) (nothing saved).`;
    if (Array.isArray(obj.would_apply)) return `Dry run: ${label} would apply ${obj.would_apply.length} migration(s): ${obj.would_apply.join(', ') || 'none'}.`;
    return `Dry run: ${label} validated (nothing saved).`;
  }
  if (Array.isArray(obj.sessions)) {
    const rows = obj.sessions as { id: string; name: string; played_on: string; currency: string; status: string }[];
    return rows.length ? rows.map(s => `${s.played_on}  ${s.status.padEnd(6)}  ${s.currency}  ${s.name}  (${s.id})`).join('\n') : 'No games.';
  }
  if (obj.session && typeof obj.session === 'object' && Array.isArray(obj.players)) {
    const s = obj.session as { id: string; name: string; played_on: string; currency: string; status: string };
    const players = obj.players as { display_name: string; state: string; bought_in_minor: string; cashed_out_minor: string; balance_minor: string }[];
    return [
      `${s.name} (${s.played_on}, ${s.currency}, ${s.status}${obj.revision ? ` rev ${obj.revision}` : ''}) [${s.id}]`,
      ...players.map(p => `  ${p.display_name.padEnd(16)} ${p.state.padEnd(10)} in ${fmt(p.bought_in_minor, s.currency)}  out ${fmt(p.cashed_out_minor, s.currency)}  bal ${fmt(p.balance_minor, s.currency)}`),
    ].join('\n');
  }
  if (Array.isArray(obj.entries) && typeof obj.currency === 'string') {
    const rows = obj.entries as { id: string; player_display_name?: string; kind: string; amount_minor: string; method: string | null; is_live?: boolean }[];
    return rows.length ? rows.map(e => `${e.is_live === false ? 'void' : 'live'}  ${e.kind.padEnd(11)}  ${fmt(e.amount_minor, obj.currency as string).padStart(10)}  ${(e.method ?? '-').padEnd(5)}  ${e.player_display_name ?? ''}  (${e.id})`).join('\n') : 'No entries.';
  }
  if (Array.isArray(obj.players)) {
    const rows = obj.players as { id: string; display_name: string }[];
    return rows.length ? rows.map(p => `${p.display_name}  (${p.id})`).join('\n') : 'No players.';
  }
  if (Array.isArray(obj.proposals)) {
    const rows = obj.proposals as { id: string; status: string; title: string; step_count: number; warning_count: number }[];
    return rows.length ? rows.map(p => `${p.status.padEnd(9)}  ${p.step_count} steps  ${p.warning_count} warns  ${p.title}  (${p.id})`).join('\n') : 'No proposals.';
  }
  if (obj.proposal && typeof obj.proposal === 'object') {
    const p = obj.proposal as { id: string; status: string; title: string; fingerprint: string; warnings?: { message: string }[]; preview?: { steps?: { summary: string }[] } };
    return [`Proposal ${p.id} [${p.status}]: ${p.title}`, `Fingerprint: ${p.fingerprint}`, ...(p.warnings ?? []).map(w => `  Warning: ${w.message}`), ...(p.preview?.steps ?? []).map(s => `  - ${s.summary}`)].join('\n');
  }
  if (obj.banker && typeof obj.banker === 'object') {
    const b = obj.banker as { id: string; username: string };
    return `Banker: ${b.username} (${b.id})${Array.isArray(obj.recovery_codes) ? `\nRecovery codes:\n${(obj.recovery_codes as string[]).join('\n')}` : ''}`;
  }
  if (Array.isArray(obj.recovery_codes)) return `Recovery codes:\n${(obj.recovery_codes as string[]).join('\n')}`;
  if (typeof obj.up_to_date === 'boolean') return `Migrations: ${(obj.applied as string[]).length}/${obj.total_migrations} applied (${(obj.pending as string[]).length} pending)`;
  if (Array.isArray(obj.applied_now)) return `Applied ${obj.applied_now.length} migration(s) (${obj.total_applied} total).`;
  return obj.ok === true ? 'OK' : JSON.stringify(data, null, 2);
}
