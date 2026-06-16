/**
 * Channel modes — shared with the signal-gateway IRC bot.
 *
 * A Signal group can be in one of three modes, set by the non-AI bot and read
 * here so NanoClaw honours them:
 *   - `ai`   — the AI agent (this) responds. (default)
 *   - `irc`  — the IRC bot owns the channel; the AI agent is MUTED.
 *   - `zero` — nobody reads it; the AI agent drops every message unread.
 *
 * Backed by a JSON file the bot writes atomically (`SIGNAL_CHANNEL_MODES_FILE`,
 * default `~/.local/share/signal-gateway/channel-modes.json`). Key = the bare
 * Signal group id (NanoClaw's platform_id is `group:<id>`, so we strip the
 * prefix). Absent / unreadable / non-signal → `ai` (safe default: never mute by
 * accident). Cached by mtime so the hot path is a cheap stat.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

export type ChannelMode = 'ai' | 'irc' | 'zero';

function modeFilePath(): string {
  return (
    process.env.SIGNAL_CHANNEL_MODES_FILE ||
    path.join(os.homedir(), '.local', 'share', 'signal-gateway', 'channel-modes.json')
  );
}

let cache: Record<string, string> = {};
let cacheMtimeMs = -1;
let cachePath = '';

function loadModes(): Record<string, string> {
  const p = modeFilePath();
  try {
    const stat = fs.statSync(p);
    // Reload when the file changes OR the configured path changes (also keeps
    // tests honest when they point the env var at a fresh file).
    if (p !== cachePath || stat.mtimeMs !== cacheMtimeMs) {
      cache = JSON.parse(fs.readFileSync(p, 'utf-8')) as Record<string, string>;
      cacheMtimeMs = stat.mtimeMs;
      cachePath = p;
    }
  } catch {
    // Missing file (bot not installed) or parse error → no modes set.
    cache = {};
    cacheMtimeMs = -1;
    cachePath = p;
  }
  return cache;
}

export function getChannelMode(channelType: string, platformId: string): ChannelMode {
  if (channelType !== 'signal') return 'ai';
  const key = platformId.startsWith('group:') ? platformId.slice('group:'.length) : platformId;
  const mode = loadModes()[key];
  return mode === 'irc' || mode === 'zero' ? mode : 'ai';
}

/**
 * In `irc`/`zero` the AI agent must not act — the IRC bot (or no one) owns the
 * channel. `zero` additionally means the message must not be read at all, so
 * callers should drop BEFORE parsing content.
 */
export function isAgentMuted(channelType: string, platformId: string): boolean {
  return getChannelMode(channelType, platformId) !== 'ai';
}

/**
 * Set a channel's mode in the shared store. Read-merge-write (so we never
 * clobber entries the gateway owns) + atomic rename (so a concurrent reader
 * never sees a half-written file). The gateway's periodic label sync picks the
 * change up and relabels the member accordingly — this is the ONLY way the AI
 * side influences the label, and it stays honest because the mode it writes is
 * self-enforcing (irc/zero actually mute the agent). Returns false on non-signal
 * or any IO failure. NOTE: a rare write-write race with the gateway can drop one
 * update; re-issue if a mode set doesn't stick.
 */
export function setChannelMode(channelType: string, platformId: string, mode: ChannelMode): boolean {
  if (channelType !== 'signal') return false;
  const key = platformId.startsWith('group:') ? platformId.slice('group:'.length) : platformId;
  const p = modeFilePath();
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    let current: Record<string, string> = {};
    try {
      current = JSON.parse(fs.readFileSync(p, 'utf-8')) as Record<string, string>;
    } catch {
      // fresh / unreadable → start empty
    }
    current[key] = mode;
    const tmp = `${p}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(current, null, 2) + '\n');
    fs.renameSync(tmp, p);
    cacheMtimeMs = -1; // invalidate our own cache so a subsequent read reflects this
    return true;
  } catch {
    return false;
  }
}
