const OUTSIDE_KEYS = new Set(['display_name', 'player_display_name', 'new_player_name', 'before_display_name', 'after_display_name', 'session_name', 'location', 'game', 'note', 'reason', 'title', 'summary', 'answer']);
const OUTSIDE_ARRAY_KEYS = new Set(['locations', 'games', 'new_player_names']);
const BOOKKEEPING = new Set(['updated_at', 'has_more', 'next_page_token', 'server_now']);
// Private-use sentinels survive JSON.stringify verbatim and are stripped from every string first.
const OPEN = '\ue000', CLOSE = '\ue001';

const isStepObject = (c?: Record<string, unknown>) =>
  Boolean(c && (('op' in c && ('input' in c || 'index' in c)) || ('command' in c && 'args' in c)));

function isOutsideField(key?: string, c?: Record<string, unknown>): boolean {
  if (!key) return false;
  if (OUTSIDE_KEYS.has(key)) return true;
  if (key === 'name') return !isStepObject(c);
  if (key === 'key') return Boolean(c && 'sessions_count' in c && 'metrics' in c);
  if (key === 'message') return Boolean(c && 'code' in c && 'severity' in c);
  return false;
}

function markOutside(value: unknown, key?: string, container?: Record<string, unknown>, wrapItem = false): unknown {
  if (typeof value === 'string') { const clean = value.replaceAll(OPEN, '').replaceAll(CLOSE, ''); return wrapItem || isOutsideField(key, container) ? `${OPEN}${clean}${CLOSE}` : clean; }
  if (Array.isArray(value)) { const w = Boolean(key && OUTSIDE_ARRAY_KEYS.has(key)); return value.map(item => markOutside(item, undefined, undefined, w)); }
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>, out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec)) { if (k === 'share_token') out.sharing_enabled = v != null; else if (v !== undefined) out[k] = markOutside(v, k, rec, false); }
    return out;
  }
  return value;
}

export const forModel = (value: unknown): string => JSON.stringify(markOutside(value)).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e').replaceAll(OPEN, '<outside>').replaceAll(CLOSE, '</outside>');
export function compact(data: unknown): unknown {
  if (data == null) return null;
  return JSON.parse(JSON.stringify(data, function (this: Record<string, unknown>, key, value: unknown) {
    if (key === 'share_token') return undefined;
    if (value === null || value === '') return Array.isArray(this) || key === '' ? value : undefined;
    return BOOKKEEPING.has(key) || (key === 'created_at' && 'updated_at' in this) ? undefined : value;
  }));
}
export function unmarked(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/<\/?outside>/g, '');
  if (Array.isArray(value)) return value.map(unmarked);
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, unmarked(v)])) : value;
}
