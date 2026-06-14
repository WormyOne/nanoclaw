import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// Heartbeat path points nowhere, so isHeartbeatFresh() is always false — the
// agent is "idle" by default and only an explicit keepalive should sustain the
// indicator past the grace window. (Mirrors a background process: turn ended,
// heartbeat stale.)
vi.mock('../../session-manager.js', () => ({
  heartbeatPath: () => '/nonexistent/typing-test/.heartbeat',
}));

import {
  setTypingAdapter,
  startTypingRefresh,
  startTypingKeepalive,
  endTypingKeepalive,
  stopTypingRefresh,
} from './index.js';

const GRACE_MS = 15000;
const REFRESH_MS = 4000;

let calls: number;

beforeEach(() => {
  vi.useFakeTimers();
  calls = 0;
  setTypingAdapter({
    async setTyping() {
      calls += 1;
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('typing keepalive', () => {
  it('plain refresh stops after the grace window when the heartbeat is stale', () => {
    startTypingRefresh('s1', 'ag', 'signal', '+100', null);
    expect(calls).toBe(1); // immediate tick

    vi.advanceTimersByTime(GRACE_MS + REFRESH_MS); // past grace
    const afterGrace = calls;

    vi.advanceTimersByTime(REFRESH_MS * 5); // well beyond — should be stopped
    expect(calls).toBe(afterGrace); // no further ticks
    stopTypingRefresh('s1');
  });

  it('keepalive sustains the indicator past the grace window, then expires at the TTL', () => {
    startTypingKeepalive('s2', 'ag', 'signal', '+100', null, 30_000);
    expect(calls).toBe(1); // immediate tick

    // Past the grace window: a plain refresh would be dead, but keepalive keeps firing.
    vi.advanceTimersByTime(16_000);
    expect(calls).toBeGreaterThanOrEqual(5);
    const atGrace = calls;

    // Still within TTL — keeps firing.
    vi.advanceTimersByTime(8_000);
    expect(calls).toBeGreaterThan(atGrace);

    // Past the 30s TTL with a stale heartbeat — it must stop.
    vi.advanceTimersByTime(10_000);
    const afterTtl = calls;
    vi.advanceTimersByTime(REFRESH_MS * 5);
    expect(calls).toBe(afterTtl);
    stopTypingRefresh('s2');
  });

  it('endTypingKeepalive winds the indicator down (stops after grace + stale heartbeat)', () => {
    startTypingKeepalive('s3', 'ag', 'signal', '+100', null, 300_000);
    vi.advanceTimersByTime(20_000); // past grace, kept alive by keepalive
    expect(calls).toBeGreaterThan(3);

    endTypingKeepalive('s3');
    const atEnd = calls;
    // Out of grace + stale heartbeat + keepalive cleared → next tick stops it.
    vi.advanceTimersByTime(REFRESH_MS * 5);
    expect(calls).toBe(atEnd);
    stopTypingRefresh('s3');
  });

  it('arm-guard: a delivery right after arming does NOT cancel the keepalive', () => {
    startTypingKeepalive('s5', 'ag', 'signal', '+100', null, 300_000);
    // The arming turn's own "starting…" ack lands almost immediately.
    vi.advanceTimersByTime(800);
    endTypingKeepalive('s5'); // within the 3s guard → must be ignored

    // Keepalive should still be alive well past the grace window.
    vi.advanceTimersByTime(20_000);
    const afterGrace = calls;
    vi.advanceTimersByTime(REFRESH_MS * 3);
    expect(calls).toBeGreaterThan(afterGrace); // still firing

    // A later result delivery (well outside the guard) does end it.
    endTypingKeepalive('s5');
    const atEnd = calls;
    vi.advanceTimersByTime(REFRESH_MS * 5);
    expect(calls).toBe(atEnd);
    stopTypingRefresh('s5');
  });

  it('caps the TTL at the 10-minute ceiling', () => {
    startTypingKeepalive('s4', 'ag', 'signal', '+100', null, 60 * 60_000); // ask for an hour
    // At ~9 min it should still be firing (under the 10 min cap)...
    vi.advanceTimersByTime(9 * 60_000);
    const atNine = calls;
    expect(atNine).toBeGreaterThan(100);
    // ...but past 10 min it must have stopped.
    vi.advanceTimersByTime(90_000);
    const afterCap = calls;
    vi.advanceTimersByTime(REFRESH_MS * 5);
    expect(calls).toBe(afterCap);
    stopTypingRefresh('s4');
  });
});
