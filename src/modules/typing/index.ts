/**
 * Typing indicator refresh — default module.
 *
 * Most platforms expire a typing indicator after 5–10s, so a one-shot
 * call on message arrival goes stale long before the agent finishes
 * thinking. This module keeps it alive by re-firing `setTyping` on a
 * short interval — but only while the agent is actually WORKING, gated
 * on the heartbeat file's mtime after an initial grace period.
 *
 * After delivering a user-facing message, the refresh is paused for
 * POST_DELIVERY_PAUSE_MS so the client-side indicator can visually
 * clear.
 *
 * Default module status:
 *   - Lives in src/modules/ for signaling (not really core), but ships
 *     on main and is imported directly by core. No registry, no hook.
 *   - Removing requires editing src/router.ts, src/delivery.ts, and
 *     src/container-runner.ts to drop the calls.
 */
import fs from 'fs';

import { heartbeatPath } from '../../session-manager.js';

const TYPING_REFRESH_MS = 4000;
/**
 * Grace window from startTypingRefresh: fire typing unconditionally
 * for this long regardless of heartbeat state. Covers container
 * spawn/wake latency (5–12s on cold start before first heartbeat).
 */
const TYPING_GRACE_MS = 15000;
/**
 * After the grace window, a heartbeat must be mtimed within this
 * many ms of now to count as "agent is working." Heartbeats land
 * every few hundred ms during active work, so 6s is well above
 * the working floor and small enough to stop typing quickly when
 * the agent goes idle.
 */
const HEARTBEAT_FRESH_MS = 6000;
/**
 * After we deliver a user-facing message, pause typing for this
 * long so the client-side indicator has time to visually clear.
 * Tuned for the longest common expiry (Discord ~10s). The interval
 * stays running; ticks inside the pause just skip the setTyping call.
 */
const POST_DELIVERY_PAUSE_MS = 10000;

/**
 * Default safety cap for an explicit keepalive (see startTypingKeepalive).
 * A long-running BACKGROUND process — decoupled from the agent's LLM turn,
 * so the heartbeat is stale — can keep the indicator alive only this long
 * before it auto-expires. Long enough for typical "create a file and
 * summarise" work, short enough that a silently-dead background script
 * can't leave the indicator stuck on. Callers may pass a smaller ttl.
 */
const KEEPALIVE_DEFAULT_MS = 5 * 60_000;
/** Hard ceiling on any caller-supplied keepalive ttl. */
const KEEPALIVE_MAX_MS = 10 * 60_000;
/**
 * Grace after arming a keepalive during which a delivered message does NOT end
 * it. Covers the in-turn case: the agent calls set_typing(on) mid-turn, then
 * its own "starting…" ack is delivered ~immediately after — that ack must not
 * cancel the keepalive it just armed. The actual RESULT lands much later (the
 * whole point is the work is long-running), well outside this window.
 */
const KEEPALIVE_ARM_GUARD_MS = 3000;

interface TypingAdapter {
  setTyping?(channelType: string, platformId: string, threadId: string | null): Promise<void>;
}

interface TypingTarget {
  agentGroupId: string;
  channelType: string;
  platformId: string;
  threadId: string | null;
  interval: NodeJS.Timeout;
  startedAt: number;
  pausedUntil: number; // epoch ms; 0 = not paused
  keepaliveUntil: number; // epoch ms; while > now, fire regardless of heartbeat. 0 = off
  keepaliveArmedAt: number; // epoch ms the current keepalive was (re)armed; 0 = never
}

let adapter: TypingAdapter | null = null;
const typingRefreshers = new Map<string, TypingTarget>();

/**
 * Bind the typing module to the channel delivery adapter so it can
 * call `setTyping`. Called once by `src/delivery.ts` inside
 * `setDeliveryAdapter`. Passing a fresh adapter replaces the prior
 * binding and leaves active refreshers in place (they'll use the
 * new adapter on their next tick).
 */
export function setTypingAdapter(a: TypingAdapter): void {
  adapter = a;
}

async function triggerTyping(channelType: string, platformId: string, threadId: string | null): Promise<void> {
  try {
    await adapter?.setTyping?.(channelType, platformId, threadId);
  } catch {
    // Typing is best-effort — don't let it fail delivery or routing.
  }
}

function isHeartbeatFresh(agentGroupId: string, sessionId: string): boolean {
  const hbPath = heartbeatPath(agentGroupId, sessionId);
  try {
    const stat = fs.statSync(hbPath);
    return Date.now() - stat.mtimeMs < HEARTBEAT_FRESH_MS;
  } catch {
    return false;
  }
}

/**
 * One refresh tick for a session. Decides whether to (re)fire the typing
 * indicator or to stop the refresher entirely. Shared by the heartbeat-gated
 * refresher (startTypingRefresh) and the explicit keepalive
 * (startTypingKeepalive).
 */
function tick(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return; // stopped externally since this tick was scheduled

  // Inside a post-delivery pause: skip setTyping but keep the interval
  // running so we resume automatically once the pause expires.
  if (entry.pausedUntil > Date.now()) return;

  const now = Date.now();

  // Explicit keepalive wins over the heartbeat gate: a long-running
  // background process has a stale heartbeat by definition, so honour the
  // caller's TTL instead of the working-floor check.
  if (entry.keepaliveUntil > now) {
    triggerTyping(entry.channelType, entry.platformId, entry.threadId).catch(() => {});
    return;
  }

  const withinGrace = now - entry.startedAt < TYPING_GRACE_MS;
  if (withinGrace || isHeartbeatFresh(entry.agentGroupId, sessionId)) {
    triggerTyping(entry.channelType, entry.platformId, entry.threadId).catch(() => {});
    return;
  }

  // Out of grace, keepalive expired, AND heartbeat stale — agent is idle,
  // stop refreshing.
  clearInterval(entry.interval);
  typingRefreshers.delete(sessionId);
}

/** Create a fresh refresher entry with its own interval. */
function createRefresher(
  sessionId: string,
  agentGroupId: string,
  channelType: string,
  platformId: string,
  threadId: string | null,
  keepaliveUntil: number,
): void {
  triggerTyping(channelType, platformId, threadId).catch(() => {});
  const interval = setInterval(() => tick(sessionId), TYPING_REFRESH_MS);
  // unref so a stale refresher can't hold the event loop alive.
  interval.unref();
  typingRefreshers.set(sessionId, {
    agentGroupId,
    channelType,
    platformId,
    threadId,
    interval,
    startedAt: Date.now(),
    pausedUntil: 0,
    keepaliveUntil,
    keepaliveArmedAt: keepaliveUntil > 0 ? Date.now() : 0,
  });
}

export function startTypingRefresh(
  sessionId: string,
  agentGroupId: string,
  channelType: string,
  platformId: string,
  threadId: string | null,
): void {
  const existing = typingRefreshers.get(sessionId);
  if (existing) {
    // Already refreshing. Fire an immediate tick for the new inbound
    // event and reset the grace window — the new message restarts
    // the container-wake latency budget. Also clear any lingering
    // post-delivery pause: a new inbound means the user expects
    // typing to show immediately.
    triggerTyping(channelType, platformId, threadId).catch(() => {});
    existing.startedAt = Date.now();
    existing.pausedUntil = 0;
    return;
  }

  createRefresher(sessionId, agentGroupId, channelType, platformId, threadId, 0);
}

/**
 * Explicitly keep the typing indicator alive for up to `ttlMs`, regardless of
 * heartbeat freshness. This is the path for work that outlives the agent's LLM
 * turn — e.g. a detached background script that signals "still working" via a
 * `typing` outbound message. The indicator stops on the next user-facing
 * message (endTypingKeepalive, called from delivery), an explicit `off`, or
 * the TTL, whichever comes first.
 */
export function startTypingKeepalive(
  sessionId: string,
  agentGroupId: string,
  channelType: string,
  platformId: string,
  threadId: string | null,
  ttlMs: number = KEEPALIVE_DEFAULT_MS,
): void {
  const until = Date.now() + Math.min(Math.max(ttlMs, 0), KEEPALIVE_MAX_MS);
  const existing = typingRefreshers.get(sessionId);
  if (existing) {
    existing.keepaliveUntil = until;
    existing.keepaliveArmedAt = Date.now();
    existing.pausedUntil = 0; // a fresh "still working" beat overrides any post-delivery pause
    existing.channelType = channelType;
    existing.platformId = platformId;
    existing.threadId = threadId;
    triggerTyping(channelType, platformId, threadId).catch(() => {});
    return;
  }
  createRefresher(sessionId, agentGroupId, channelType, platformId, threadId, until);
}

/**
 * Clear keepalive mode for a session (without touching a heartbeat-gated
 * refresher). Called when a user-facing message is delivered — the result
 * has landed, so the "still working" indicator should wind down. No-op if no
 * refresher is active.
 */
export function endTypingKeepalive(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry || entry.keepaliveUntil === 0) return;
  // Ignore the arming turn's own ack — only a message delivered after the
  // guard window (i.e. the actual result) winds the keepalive down.
  if (Date.now() - entry.keepaliveArmedAt < KEEPALIVE_ARM_GUARD_MS) return;
  entry.keepaliveUntil = 0;
}

/**
 * Pause the typing refresh for POST_DELIVERY_PAUSE_MS. Called after
 * a user-facing message is delivered so the client-side indicator
 * has a chance to visually clear before the agent's next SDK event
 * pushes it back on. No-op if no refresh is active for this session.
 */
export function pauseTypingRefreshAfterDelivery(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return;
  entry.pausedUntil = Date.now() + POST_DELIVERY_PAUSE_MS;
}

export function stopTypingRefresh(sessionId: string): void {
  const entry = typingRefreshers.get(sessionId);
  if (!entry) return;
  clearInterval(entry.interval);
  typingRefreshers.delete(sessionId);
}
