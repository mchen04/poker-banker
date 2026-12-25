import { z } from 'zod';
import { ApiError } from '../errors.js';

export const DEFAULT_PAGE_LIMIT = 100;
export const MAX_PAGE_LIMIT = 100;

export const pageLimit = z.number().int().min(1).max(MAX_PAGE_LIMIT)
  .describe(`Max rows per page (1-${MAX_PAGE_LIMIT}, default ${DEFAULT_PAGE_LIMIT})`);
export const pageToken = z.string().min(1).max(512)
  .describe('Opaque keyset cursor returned as next_page_token by a previous page');
export const optionalPageLimit = pageLimit.optional().describe(`Max rows per page (1-${MAX_PAGE_LIMIT}, default ${DEFAULT_PAGE_LIMIT})`);
export const optionalPageToken = pageToken.optional().describe('Opaque keyset cursor returned as next_page_token by a previous page');

const envelopeSchema = z.strictObject({ v: z.literal(1), op: z.string().min(1).max(64), k: z.array(z.unknown()) });
const invalidToken = () => new ApiError(400, 'invalid_page_token', 'Page token is invalid');

export function encodePageToken(op: string, key: readonly unknown[]): string {
  return Buffer.from(JSON.stringify({ v: 1, op, k: key }), 'utf8').toString('base64url');
}

export function decodePageToken<T>(op: string, token: string, keySchema: z.ZodType<T>): T {
  let decoded: unknown;
  try { decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')); } catch { throw invalidToken(); }
  const envelope = envelopeSchema.safeParse(decoded);
  if (!envelope.success || envelope.data.op !== op) throw invalidToken();
  const parsed = keySchema.safeParse(envelope.data.k);
  if (!parsed.success) throw invalidToken();
  return parsed.data;
}

export function slicePage<T>(rows: T[], limit: number, total: number, op: string, keyOf: (row: T) => readonly unknown[]) {
  const has_more = rows.length > limit;
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return { items, total, has_more, next_page_token: has_more && last ? encodePageToken(op, keyOf(last)) : null };
}
