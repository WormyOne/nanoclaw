#!/usr/bin/env bun
/**
 * nano-typing — keep the chat "typing…/writing…" indicator alive from a
 * DETACHED background process.
 *
 * MCP tools (including set_typing) only run during the agent's LLM turn, so a
 * background script that outlives the turn can't use them. This tiny CLI is the
 * escape hatch: it writes the same `{ action: 'typing' }` system message the
 * set_typing tool writes, straight into outbound.db, which the host's delivery
 * loop turns into a keepalive.
 *
 *   nano-typing on  [ttlSeconds]   # keep the indicator alive (default cap 300s)
 *   nano-typing off                # stop it now
 *
 * Self-contained — no imports from the agent-runner (mirrors cli/ncl.ts), so it
 * runs even when the agent-runner process isn't actively in a turn. It is a
 * second writer to outbound.db alongside the agent-runner; SQLite's own file
 * locking (with busy_timeout) serializes the two infrequent writers safely.
 */
import { Database } from 'bun:sqlite';

const INBOUND_DB = '/workspace/inbound.db';
const OUTBOUND_DB = '/workspace/outbound.db';

function usageAndExit(): never {
  console.error('usage: nano-typing on [ttlSeconds] | off');
  process.exit(2);
}

const [, , verbRaw, ttlRaw] = process.argv;
const verb = (verbRaw ?? '').toLowerCase();
if (verb !== 'on' && verb !== 'off') usageAndExit();

function generateId(): string {
  return `typing-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

const inbound = new Database(INBOUND_DB, { readonly: true });
const outbound = new Database(OUTBOUND_DB);
outbound.exec('PRAGMA journal_mode=DELETE');
outbound.exec('PRAGMA busy_timeout=5000');

// Session routing — same row the MCP tools read for the default destination.
const routing = inbound
  .query('SELECT channel_type, platform_id, thread_id FROM session_routing WHERE id = 1')
  .get() as { channel_type: string | null; platform_id: string | null; thread_id: string | null } | undefined;

if (!routing?.channel_type || !routing.platform_id) {
  // No routable conversation — nothing to show. Succeed quietly so a wrapping
  // background script doesn't treat this as an error.
  console.error('nano-typing: no channel routing for this session — nothing to do');
  process.exit(0);
}

const content: Record<string, unknown> = {
  action: 'typing',
  state: verb,
  channelType: routing.channel_type,
  platformId: routing.platform_id,
  threadId: routing.thread_id,
};
if (verb === 'on' && ttlRaw !== undefined) {
  const ttlSeconds = Number(ttlRaw);
  if (Number.isFinite(ttlSeconds) && ttlSeconds > 0) content.ttlMs = Math.round(ttlSeconds * 1000);
}

// Next odd seq — container uses odd, host uses even; computed across both DBs
// to preserve global ordering (mirrors db/messages-out.ts writeMessageOut).
const maxOut = (outbound.query('SELECT COALESCE(MAX(seq), 0) AS m FROM messages_out').get() as { m: number }).m;
const maxIn = (inbound.query('SELECT COALESCE(MAX(seq), 0) AS m FROM messages_in').get() as { m: number }).m;
const max = Math.max(maxOut, maxIn);
const nextSeq = max % 2 === 0 ? max + 1 : max + 2;

outbound
  .query(
    `INSERT INTO messages_out (id, seq, in_reply_to, timestamp, deliver_after, recurrence, kind, platform_id, channel_type, thread_id, content)
     VALUES ($id, $seq, NULL, datetime('now'), NULL, NULL, 'system', NULL, NULL, NULL, $content)`,
  )
  .run({ $id: generateId(), $seq: nextSeq, $content: JSON.stringify(content) });

console.error(`nano-typing: ${verb}${content.ttlMs ? ` (ttl ${content.ttlMs}ms)` : ''} queued`);
process.exit(0);
