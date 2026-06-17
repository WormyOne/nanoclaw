/**
 * Signal channel adapter for NanoClaw v2.
 *
 * Uses signal-cli's TCP JSON-RPC daemon for bidirectional messaging.
 * Requires signal-cli (https://github.com/AsamK/signal-cli) installed
 * and a linked account.
 *
 * Ported from v1 — see v1 source for commit history.
 */
import { execFileSync, execSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import type { ChannelAdapter, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';
import { registerChannelAdapter } from './channel-registry.js';
import { DATA_DIR, GROUPS_DIR } from '../config.js';
import { randomUUID } from 'node:crypto';

import { getAgentGroup } from '../db/agent-groups.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  deleteMessagingGroup,
  deleteMessagingGroupAgent,
  getMessagingGroupAgents,
  getMessagingGroupByPlatform,
  getMessagingGroupsByChannel,
} from '../db/messaging-groups.js';
import { deleteDestination, getDestinationByTarget } from '../modules/agent-to-agent/db/agent-destinations.js';
import { registerApprovalHandler, requestApproval } from '../modules/approvals/primitive.js';
import { setChannelMode } from '../modules/channel-modes.js';
import { insertMessage } from '../db/session-db.js';
import { registerDeliveryAction, type DeliveryActionHandler } from '../delivery.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';

// ---------------------------------------------------------------------------
// Signal CLI daemon management
// ---------------------------------------------------------------------------

interface DaemonHandle {
  stop: () => void;
  exited: Promise<void>;
  isExited: () => boolean;
}

/**
 * Delete daemon-side `/tmp` staging files AFTER a grace period rather than
 * immediately. signal-cli's `send`/`updateGroup` RPCs RETURN before the
 * attachment/avatar UPLOAD to Signal's CDN finishes (the upload is async), so
 * deleting the staged file the instant the RPC resolves RACES that upload:
 * large/slow payloads (animated GIFs, group avatars) lose the race and the
 * daemon hits `AttachmentInvalidException: ... No such file or directory` — the
 * attachment never arrives and an avatar change distributes as "removed". Small
 * fast files win the race, which is why it looked intermittent. Deferring the
 * `rm` lets every upload complete first. Host-side temp files are NOT deferred:
 * signal-cli only ever reads the in-container copy, so they're free immediately.
 * unref() so a pending timer never holds up shutdown.
 */
function deferDaemonTmpCleanup(container: string | undefined, containerPaths: string[], delayMs = 90_000): void {
  if (!container || containerPaths.length === 0) return;
  const timer = setTimeout(() => {
    try {
      execFileSync('docker', ['exec', '-u', '0', container, 'rm', '-f', ...containerPaths], { stdio: 'ignore' });
    } catch {
      /* best-effort; the daemon's /tmp clears on container restart regardless */
    }
  }, delayMs);
  timer.unref?.();
}

function spawnSignalDaemon(cliPath: string, account: string, host: string, port: number): DaemonHandle {
  const args: string[] = [];
  if (account) args.push('-a', account);
  args.push('daemon', '--tcp', `${host}:${port}`, '--no-receive-stdout');
  args.push('--receive-mode', 'on-start');

  const child = spawn(cliPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let exited = false;

  const exitedPromise = new Promise<void>((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      if (code !== 0 && code !== null) {
        const reason = signal ? `signal ${signal}` : `code ${code}`;
        log.error('signal-cli daemon exited', { reason });
      }
      resolve();
    });
    child.on('error', (err) => {
      exited = true;
      log.error('signal-cli spawn error', { err });
      resolve();
    });
  });

  child.stdout?.on('data', (data: Buffer) => {
    for (const line of data.toString().split(/\r?\n/)) {
      if (line.trim()) log.debug('signal-cli stdout', { line: line.trim() });
    }
  });
  child.stderr?.on('data', (data: Buffer) => {
    for (const line of data.toString().split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (/\b(ERROR|WARN|FAILED|SEVERE)\b/i.test(line)) {
        log.warn('signal-cli stderr', { line: line.trim() });
      } else {
        log.debug('signal-cli stderr', { line: line.trim() });
      }
    }
  });

  return {
    stop: () => {
      if (!child.killed && !exited) child.kill('SIGTERM');
    },
    exited: exitedPromise,
    isExited: () => exited,
  };
}

// ---------------------------------------------------------------------------
// TCP JSON-RPC client for signal-cli daemon (--tcp mode)
//
// signal-cli 0.14.x --tcp exposes a newline-delimited JSON-RPC socket.
// Requests are sent as JSON + newline; responses and push notifications
// (inbound messages) arrive the same way.
// ---------------------------------------------------------------------------

const RPC_TIMEOUT_MS = 15_000;

class SignalTcpClient {
  private socket: Socket | null = null;
  private buffer = '';
  private pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private onNotification: ((method: string, params: unknown) => void) | null = null;
  private onClose: (() => void) | null = null;

  constructor(
    private host: string,
    private port: number,
  ) {}

  connect(handlers?: {
    onNotification?: (method: string, params: unknown) => void;
    onClose?: () => void;
  }): Promise<void> {
    this.onNotification = handlers?.onNotification ?? null;
    this.onClose = handlers?.onClose ?? null;
    return new Promise((resolve, reject) => {
      const sock = createConnection(this.port, this.host, () => {
        this.socket = sock;
        resolve();
      });
      sock.on('error', (err) => {
        if (!this.socket) {
          reject(err);
          return;
        }
        log.warn('Signal TCP socket error', { err });
      });
      sock.on('data', (chunk) => this.onData(chunk));
      sock.on('close', () => {
        const wasConnected = this.socket !== null;
        this.socket = null;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('Signal TCP connection closed'));
        }
        this.pending.clear();
        if (wasConnected) this.onClose?.();
      });
    });
  }

  async rpc<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    if (!this.socket) throw new Error('Signal TCP not connected');
    const id = Math.random().toString(36).slice(2);
    const msg = JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n';

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Signal RPC timeout: ${method}`));
      }, RPC_TIMEOUT_MS);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      this.socket!.write(msg);
    });
  }

  close() {
    this.socket?.destroy();
    this.socket = null;
  }

  isConnected(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  private onData(chunk: Buffer) {
    this.buffer += chunk.toString();
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line) this.handleLine(line);
      newlineIdx = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string) {
    let parsed: any;
    try {
      parsed = JSON.parse(line);
    } catch {
      log.debug('Signal TCP: unparseable line', { line: line.slice(0, 200) });
      return;
    }

    if (parsed.id && this.pending.has(parsed.id)) {
      const p = this.pending.get(parsed.id)!;
      this.pending.delete(parsed.id);
      clearTimeout(p.timer);
      if (parsed.error) {
        p.reject(new Error(parsed.error.message ?? 'Signal RPC error'));
      } else {
        p.resolve(parsed.result);
      }
      return;
    }

    if (parsed.method && this.onNotification) {
      this.onNotification(parsed.method, parsed.params);
    }
  }
}

async function signalTcpCheck(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(result);
    };
    const sock = createConnection(port, host, () => finish(true));
    sock.on('error', () => finish(false));
    const timer = setTimeout(() => finish(false), 5000);
  });
}

// ---------------------------------------------------------------------------
// Echo cache
// ---------------------------------------------------------------------------

const ECHO_TTL_MS = 10_000;

/**
 * Per-recipient dedup for messages we sent ourselves.
 *
 * signal-cli echoes our own outbound back via syncMessage (and, for Note to
 * Self, via sentMessage-with-self-destination). Without dedup, the agent sees
 * its own replies as new inbound and loops. We remember `(platformId, text)`
 * briefly after every send, and drop the first match within TTL.
 *
 * Keying on text alone is not enough: if we send "hi" to Alice and Bob then
 * sends "hi" from a different chat, Bob's real message gets silently dropped.
 */
class EchoCache {
  private entries = new Map<string, number>();

  private keyFor(platformId: string, text: string): string {
    return `${platformId}\x00${text.trim()}`;
  }

  remember(platformId: string, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    this.entries.set(this.keyFor(platformId, trimmed), Date.now());
    this.cleanup();
  }

  isEcho(platformId: string, text: string): boolean {
    const trimmed = text.trim();
    if (!trimmed) return false;
    const key = this.keyFor(platformId, trimmed);
    const ts = this.entries.get(key);
    if (!ts) return false;
    if (Date.now() - ts > ECHO_TTL_MS) {
      this.entries.delete(key);
      return false;
    }
    this.entries.delete(key);
    return true;
  }

  private cleanup(): void {
    const now = Date.now();
    for (const [key, ts] of this.entries) {
      if (now - ts > ECHO_TTL_MS) this.entries.delete(key);
    }
  }
}

// ---------------------------------------------------------------------------
// Signal envelope types
// ---------------------------------------------------------------------------

interface SignalQuote {
  id?: number;
  author?: string;
  authorNumber?: string;
  authorUuid?: string;
  authorName?: string;
  text?: string;
}

interface SignalMention {
  start?: number;
  length?: number;
  uuid?: string;
  number?: string;
  name?: string;
}

/**
 * Shortcode names the agent's add_reaction tool emits (e.g. "thumbs_up") →
 * the unicode emoji Signal's sendReaction expects. Raw unicode passes
 * through untouched; unknown shortcodes are dropped with a warning.
 */
const EMOJI_SHORTCODES: Record<string, string> = {
  thumbs_up: '👍',
  '+1': '👍',
  thumbs_down: '👎',
  '-1': '👎',
  heart: '❤️',
  eyes: '👀',
  white_check_mark: '✅',
  heavy_check_mark: '✔️',
  tada: '🎉',
  fire: '🔥',
  joy: '😂',
  laughing: '😆',
  smile: '😄',
  pray: '🙏',
  clap: '👏',
  thinking_face: '🤔',
  wave: '👋',
  rocket: '🚀',
  sparkles: '✨',
  ok_hand: '👌',
  sob: '😭',
  cry: '😢',
  star: '⭐',
  '100': '💯',
  warning: '⚠️',
  question: '❓',
  exclamation: '❗',
  worm: '🪱',
  bug: '🐛',
  snake: '🐍',
  raised_hands: '🙌',
  muscle: '💪',
  salute: '🫡',
  handshake: '🤝',
  point_up: '☝️',
  raised_hand: '✋',
  v: '✌️',
  crossed_fingers: '🤞',
  heart_eyes: '😍',
  smiling_face_with_hearts: '🥰',
  grin: '😁',
  grinning: '😀',
  sweat_smile: '😅',
  rofl: '🤣',
  wink: '😉',
  slightly_smiling_face: '🙂',
  upside_down_face: '🙃',
  neutral_face: '😐',
  grimacing: '😬',
  scream: '😱',
  astonished: '😲',
  exploding_head: '🤯',
  mind_blown: '🤯',
  zany_face: '🤪',
  sunglasses: '😎',
  nerd_face: '🤓',
  robot: '🤖',
  alien: '👽',
  ghost: '👻',
  skull: '💀',
  poop: '💩',
  egg: '🥚',
  hatching_chick: '🐣',
  chicken: '🐔',
  party: '🥳',
  partying_face: '🥳',
  confetti_ball: '🎊',
  balloon: '🎈',
  gift: '🎁',
  trophy: '🏆',
  medal: '🏅',
  crown: '👑',
  gem: '💎',
  zap: '⚡',
  boom: '💥',
  bulb: '💡',
  hourglass: '⏳',
  alarm_clock: '⏰',
  checkered_flag: '🏁',
  dart: '🎯',
  eyes_rolling: '🙄',
  roll_eyes: '🙄',
  shrug: '🤷',
  facepalm: '🤦',
  pleading_face: '🥺',
  hot_face: '🥵',
  cold_face: '🥶',
  green_heart: '💚',
  blue_heart: '💙',
  purple_heart: '💜',
  yellow_heart: '💛',
  orange_heart: '🧡',
  black_heart: '🖤',
  broken_heart: '💔',
  sparkling_heart: '💖',
  red_circle: '🔴',
  green_circle: '🟢',
  x: '❌',
  no_entry: '⛔',
  white_circle: '⚪',
};

function resolveEmoji(raw: string): string | null {
  if (!raw) return null;
  if (/[^\x00-\x7f]/.test(raw)) return raw; // already unicode — pass through
  return EMOJI_SHORTCODES[raw.toLowerCase().replace(/^:|:$/g, '')] ?? null;
}

interface SignalAttachment {
  id?: string;
  contentType?: string;
  filename?: string;
  size?: number;
  caption?: string;
}

interface SignalDataMessage {
  timestamp?: number;
  message?: string;
  mentions?: SignalMention[];
  // groupInfo.type: "DELIVER" (normal message to a group) | "UPDATE"
  // (group metadata/membership change — no message text).
  groupInfo?: { groupId?: string; groupName?: string; revision?: number; type?: string };
  groupV2?: { id?: string };
  quote?: SignalQuote;
  reaction?: {
    emoji?: string;
    targetAuthor?: string;
    targetSentTimestamp?: number;
    isRemove?: boolean;
  };
  attachments?: SignalAttachment[];
  // System / control events (field names verified against signal-cli's
  // Json*Message records). Each is mutually exclusive with normal text.
  remoteDelete?: { timestamp?: number };
  pinMessage?: { targetSentTimestamp?: number; targetAuthorUuid?: string; targetAuthorNumber?: string };
  unpinMessage?: { targetSentTimestamp?: number; targetAuthorUuid?: string; targetAuthorNumber?: string };
  // Poll vote: targetSentTimestamp identifies the poll; optionIndexes are the
  // voter's current selection; voteCount increments each re-vote (latest wins).
  pollVote?: {
    author?: string;
    authorNumber?: string;
    authorUuid?: string;
    targetSentTimestamp?: number;
    optionIndexes?: number[];
    voteCount?: number;
  };
}

interface SignalEnvelope {
  source?: string;
  sourceName?: string;
  sourceNumber?: string;
  sourceUuid?: string;
  dataMessage?: SignalDataMessage;
  // Edited messages arrive as a top-level sibling of dataMessage:
  // { targetSentTimestamp, dataMessage: <the new content> }.
  editMessage?: { targetSentTimestamp?: number; dataMessage?: SignalDataMessage };
  syncMessage?: {
    sentMessage?: SignalDataMessage & {
      destination?: string;
      destinationNumber?: string;
    };
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Replace inline `@<placeholder>` mention markers with display names so the
 * agent sees `@Alice` instead of a raw UUID. Signal's protocol uses a single
 * placeholder character (typically U+FFFC) at each mention's `start` offset.
 */
function resolveMentions(text: string, mentions?: SignalMention[]): string {
  if (!mentions || mentions.length === 0) return text;
  const sorted = [...mentions].sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  let result = '';
  let cursor = 0;
  for (const m of sorted) {
    const start = m.start ?? 0;
    const length = m.length ?? 1;
    const name = m.name || m.number || (m.uuid ? m.uuid.slice(0, 8) : 'someone');
    if (start < cursor) continue;
    result += text.slice(cursor, start) + `@${name}`;
    cursor = start + length;
  }
  result += text.slice(cursor);
  return result;
}

/**
 * Optional voice-note transcription. Tries (in order):
 *   1. local whisper.cpp CLI when `WHISPER_BIN` is set
 *   2. OpenAI Whisper API when `OPENAI_API_KEY` is set
 * Returns null if neither path is configured or transcription fails — caller
 * falls back to a `[Voice Message]` placeholder.
 *
 * Signal voice notes are AAC/ADTS; whisper-cpp wants WAV. ffmpeg is invoked
 * if available to convert; if ffmpeg is missing the local path is skipped.
 */
async function transcribeAudioOptional(filePath: string): Promise<string | null> {
  const whisperBin = process.env.WHISPER_BIN;
  if (whisperBin) {
    try {
      const wavPath = `${filePath}.wav`;
      execSync(`ffmpeg -y -loglevel error -i "${filePath}" -ar 16000 -ac 1 "${wavPath}"`, { stdio: 'ignore' });
      const model = process.env.WHISPER_MODEL || `${homedir()}/.local/share/whisper/models/ggml-base.en.bin`;
      const out = execSync(`"${whisperBin}" -m "${model}" -f "${wavPath}" -nt -otxt -of "${wavPath}"`, {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      try {
        unlinkSync(wavPath);
        unlinkSync(`${wavPath}.txt`);
      } catch {}
      const text = out.replace(/\[[^\]]*\]/g, '').trim();
      if (text) return text;
    } catch (err) {
      log.debug('Signal: local whisper transcription failed, trying OpenAI', { err });
    }
  }

  const apiKey = process.env.OPENAI_API_KEY;
  if (apiKey) {
    try {
      const buf = readFileSync(filePath);
      const boundary = `----nanoclaw-${Date.now()}`;
      const body = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\nwhisper-1\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.aac"\r\nContent-Type: audio/aac\r\n\r\n`,
        ),
        buf,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const res = await fetch('https://api.openai.com/v1/audio/transcriptions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
        },
        body,
      });
      if (res.ok) {
        const json = (await res.json()) as { text?: string };
        if (json.text) return json.text.trim();
      }
    } catch (err) {
      log.debug('Signal: OpenAI transcription failed', { err });
    }
  }

  return null;
}

function chunkText(text: string, limit: number): string[] {
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    if (remaining.length <= limit) {
      chunks.push(remaining);
      break;
    }
    let splitAt = remaining.lastIndexOf('\n', limit);
    if (splitAt <= 0) splitAt = limit;
    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt).replace(/^\n/, '');
  }
  return chunks;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Signal text styles — convert Markdown to Signal's offset-based formatting
// ---------------------------------------------------------------------------

interface SignalTextStyle {
  style: 'BOLD' | 'ITALIC' | 'STRIKETHROUGH' | 'MONOSPACE' | 'SPOILER';
  start: number;
  length: number;
}

interface StyledText {
  text: string;
  textStyles: SignalTextStyle[];
}

/**
 * Convert Markdown-ish input to Signal's offset-based style ranges.
 *
 * Walks the input recursively: at each level we find the leftmost matching
 * pattern, descend into its captured inner text (so `**bold with \`code\`
 * inside**` stays bold-plus-monospace rather than leaking stripped markers),
 * then continue past the match. Style offsets are recorded against the
 * *output* text length as it's built, so nested styles always point at the
 * right span of the final plain text.
 */
function parseSignalStyles(input: string): StyledText {
  const styles: SignalTextStyle[] = [];

  // Ordering matters: longer/greedier delimiters first so `` ``` `` beats
  // `` ` ``, `**` beats `*`. The italic-`*` pattern refuses to start on
  // whitespace so `*` isn't mistakenly opened on " * " in list-like text.
  const patterns: Array<{ regex: RegExp; style: SignalTextStyle['style'] }> = [
    { regex: /```([\s\S]+?)```/, style: 'MONOSPACE' },
    { regex: /`([^`]+)`/, style: 'MONOSPACE' },
    { regex: /\*\*([^]+?)\*\*/, style: 'BOLD' },
    { regex: /~~([^]+?)~~/, style: 'STRIKETHROUGH' },
    { regex: /\|\|([^]+?)\|\|/, style: 'SPOILER' },
    { regex: /\*([^*\s][^*]*?)\*/, style: 'ITALIC' },
    { regex: /_([^_\s][^_]*?)_/, style: 'ITALIC' },
  ];

  function walk(segment: string, outputBase: number): string {
    let earliest: { start: number; match: RegExpExecArray; style: SignalTextStyle['style'] } | null = null;
    for (const { regex, style } of patterns) {
      const m = regex.exec(segment);
      if (!m) continue;
      if (earliest === null || m.index < earliest.start) {
        earliest = { start: m.index, match: m, style };
      }
    }
    if (!earliest) return segment;

    const before = segment.slice(0, earliest.start);
    const fullMatch = earliest.match[0];
    const inner = earliest.match[1];
    const afterStart = earliest.start + fullMatch.length;
    const after = segment.slice(afterStart);

    const innerOut = walk(inner, outputBase + before.length);
    styles.push({
      style: earliest.style,
      start: outputBase + before.length,
      length: innerOut.length,
    });
    const afterOut = walk(after, outputBase + before.length + innerOut.length);

    return before + innerOut + afterOut;
  }

  const text = walk(input, 0);
  return { text, textStyles: styles };
}

// ---------------------------------------------------------------------------
// SignalAdapter — v2 ChannelAdapter implementation
// ---------------------------------------------------------------------------

/**
 * Platform ID format:
 *   DM:    phone number or UUID (e.g. "+15555550123")
 *   Group: "group:<groupId>" (e.g. "group:abc123")
 *
 * channelType is always "signal". The router combines channelType + platformId
 * to look up or create the messaging_group.
 */
// One signal adapter owns the daemon per process; guard the global delivery-action
// registration so a reconnect (setup re-run) doesn't re-register the handler.
let createGroupActionRegistered = false;

export function createSignalAdapter(config: {
  cliPath: string;
  account: string;
  tcpHost: string;
  tcpPort: number;
  manageDaemon: boolean;
  signalDataDir: string;
  // When signal-cli runs in a Docker container (daemon not on this host),
  // attachments live in the container's volume, unreadable at signalDataDir.
  // Set these to pull attachment bytes out via `docker cp`.
  attachmentContainer?: string;
  attachmentContainerDir?: string;
  // Local whisper-asr sidecar endpoint for inbound voice-note transcription
  // (e.g. http://127.0.0.1:9000/asr). Unset → voice notes surface as a file.
  whisperUrl?: string;
  // Local Bark singing/TTS sidecar endpoint (e.g. http://127.0.0.1:9001/sing).
  // Returns ogg/opus. Unset → send_song reports the feature isn't available.
  barkUrl?: string;
}): ChannelAdapter {
  let daemon: DaemonHandle | null = null;
  let tcp: SignalTcpClient | null = null;
  let connected = false;
  // All identifiers that mean "the bot": E.164 number, PNI (getUserStatus
  // resolves number->PNI), and ACI (harvested from our own membership entry
  // in listGroups — group mentions carry the ACI, NOT the PNI; matching only
  // getUserStatus's uuid silently misses every real mention).
  const ownIds = new Set<string>([config.account]);
  let directoryTimer: ReturnType<typeof setInterval> | null = null;
  const echoCache = new EchoCache();
  let setup: ChannelSetup | null = null;

  // Inbound message id -> author, so outbound reactions/quotes in GROUPS can
  // supply signal-cli's required author (in DMs the peer is always the
  // author). Bounded FIFO — reactions/replies target recent messages.
  const reactionTargets = new Map<string, string>();
  function rememberReactionTarget(id: string, author: string): void {
    if (!id || !author) return;
    reactionTargets.set(id, author);
    if (reactionTargets.size > 500) {
      const oldest = reactionTargets.keys().next().value;
      if (oldest !== undefined) reactionTargets.delete(oldest);
    }
    // Persisted (piggybacks the tally file) — restarts used to wipe the
    // author cache, breaking quotes/reactions against anything earlier.
    saveReactionTally();
  }

  function authorCacheMissInfo(): Record<string, unknown> {
    const keys = [...reactionTargets.keys()];
    return { cacheSize: keys.length, newestKeys: keys.slice(-3).join(',') };
  }

  // Open interactive questions per chat, FIFO. Signal has no buttons, so
  // question/approval cards are rendered as numbered text and typed replies
  // are converted back into onAction payloads. Strict ordering: replies
  // always resolve the OLDEST open card (concurrent cards previously
  // overwrote each other and replies matched the wrong one); when a card is
  // answered, the next queued one is re-prompted automatically.
  type OpenCard = {
    questionId: string;
    title: string;
    options: Array<{ label: string; value: string; selectedLabel?: string }>;
  };
  const pendingQuestionsByChat = new Map<string, OpenCard[]>();

  function renderCardText(card: OpenCard, queuedBehind: number): string {
    const lines = [
      card.title,
      '',
      ...card.options.map((o, i) => `${i + 1}. ${o.label}`),
      '',
      'Reply with a number or the option text.',
    ];
    if (queuedBehind > 0) {
      lines.push(`(${queuedBehind} more request${queuedBehind > 1 ? 's' : ''} queued after this one)`);
    }
    return lines.join('\n');
  }

  // Names observed on inbound envelopes (sourceName = sender's profile name
  // at send time), keyed by uuid/number. Humans additionally see their own
  // device-local address book and nicknames — those never cross the wire, so
  // this observed cache is the honest best available: it covers everyone
  // who has ever sent a message this connection.
  const observedNames = new Map<string, string>();

  // Reaction tally: target message timestamp -> chat + (emoji -> senders).
  // Tracks every reaction we observe (adds AND removals) so reaction-change
  // events report current state and the agent can query it on demand via
  // signal-reactions.json. Persisted to disk so restarts don't lose it —
  // though messages reacted to while the adapter was DOWN are gone forever
  // (Signal has no fetch-reactions API), which the file's note states.
  const reactionTally = new Map<string, { platformId: string; byEmoji: Map<string, Set<string>> }>();
  let tallyObservedSince = new Date().toISOString();

  function tallyFilePath(): string {
    return join(DATA_DIR, 'signal-reaction-tally.json');
  }

  function loadReactionTally(): void {
    try {
      if (!existsSync(tallyFilePath())) return;
      const raw = JSON.parse(readFileSync(tallyFilePath(), 'utf-8')) as {
        observedSince?: string;
        entries?: Array<{ target: string; platformId: string; reactions: Record<string, string[]> }>;
        authors?: Record<string, string>;
      };
      if (raw.observedSince) tallyObservedSince = raw.observedSince;
      for (const e of raw.entries ?? []) {
        const byEmoji = new Map<string, Set<string>>();
        for (const [emoji, senders] of Object.entries(e.reactions)) {
          byEmoji.set(emoji, new Set(senders));
        }
        reactionTally.set(e.target, { platformId: e.platformId, byEmoji });
      }
      for (const [id, author] of Object.entries(raw.authors ?? {})) {
        reactionTargets.set(id, author);
      }
      log.info('Signal reaction tally loaded', {
        entries: reactionTally.size,
        authors: reactionTargets.size,
      });
    } catch (err) {
      log.info('Signal: reaction tally load failed (starting fresh)', { err: String(err) });
    }
  }

  function saveReactionTally(): void {
    try {
      const entries = [...reactionTally.entries()].map(([target, t]) => ({
        target,
        platformId: t.platformId,
        reactions: Object.fromEntries([...t.byEmoji.entries()].map(([e, s]) => [e, [...s]])),
      }));
      writeFileSync(
        tallyFilePath(),
        JSON.stringify(
          {
            observedSince: tallyObservedSince,
            entries,
            authors: Object.fromEntries(reactionTargets),
          },
          null,
          2,
        ) + '\n',
      );
    } catch (err) {
      log.info('Signal: reaction tally save failed', { err: String(err) });
    }
  }

  /** Workspace view of the tally, sender ids resolved to names where known. */
  function writeReactionsWorkspaceFile(): void {
    try {
      const entries = [...reactionTally.entries()].map(([target, t]) => ({
        messageId: target,
        chat: t.platformId,
        reactions: Object.fromEntries(
          [...t.byEmoji.entries()]
            .filter(([, s]) => s.size > 0)
            .map(([e, s]) => [e, [...s].map((id) => observedNames.get(id) ?? id)]),
        ),
      }));
      // Per-chat scoping: each folder sees only the reaction tallies for the
      // chats it is wired to. A reaction tally is inherently per-message, so
      // there is no shared-knowledge half here (unlike contacts) — scope it
      // strictly. Unmatched entries fail closed (not written anywhere).
      const chatsByFolderMap = chatsByFolder();
      for (const folder of signalWiredFolders()) {
        const dir = join(GROUPS_DIR, folder);
        if (!existsSync(dir)) continue;
        const chats = chatsByFolderMap.get(folder) ?? new Set<string>();
        const scoped = entries.filter((e) => chats.has(e.chat));
        const payload =
          JSON.stringify(
            {
              observedSince: tallyObservedSince,
              note: 'Reactions observed by the host adapter (adds and removals applied), scoped to the chats this agent is wired to. Reactions sent while the adapter was offline are not recoverable — Signal has no fetch API for them.',
              entries: scoped,
            },
            null,
            2,
          ) + '\n';
        writeFileSync(join(dir, 'signal-reactions.json'), payload);
      }
    } catch (err) {
      log.info('Signal: reactions workspace write failed', { err: String(err) });
    }
  }

  // ── Polls ──────────────────────────────────────────────────────────────────
  // We track polls WE create (id → question/options/chat) and the votes that
  // come back (per-voter latest selection), then write the tally + voter ids to
  // signal-polls.json in each wired workspace so the agent can act on results
  // (e.g. create a group of everyone who chose an option). Persisted so votes
  // survive restarts; like reactions, votes cast while offline are unrecoverable.
  interface PollDef {
    platformId: string;
    question: string;
    options: string[];
    createdAt: string;
  }
  interface PollVoteRec {
    number?: string;
    uuid?: string;
    name?: string;
    optionIndexes: number[];
    voteCount: number;
  }
  const pollDefs = new Map<string, PollDef>();
  const pollVotes = new Map<string, Map<string, PollVoteRec>>();

  function pollStatePath(): string {
    return join(DATA_DIR, 'signal-poll-state.json');
  }

  function savePollState(): void {
    try {
      const data = {
        defs: [...pollDefs.entries()].map(([id, d]) => ({ id, ...d })),
        votes: [...pollVotes.entries()].map(([id, m]) => ({ id, votes: [...m.values()] })),
      };
      writeFileSync(pollStatePath(), JSON.stringify(data, null, 2) + '\n');
    } catch (err) {
      log.info('Signal: poll state save failed', { err: String(err) });
    }
  }

  function loadPollState(): void {
    try {
      if (!existsSync(pollStatePath())) return;
      const data = JSON.parse(readFileSync(pollStatePath(), 'utf-8')) as {
        defs?: Array<PollDef & { id: string }>;
        votes?: Array<{ id: string; votes: PollVoteRec[] }>;
      };
      for (const d of data.defs ?? []) {
        const { id, ...def } = d;
        pollDefs.set(id, def);
      }
      for (const v of data.votes ?? []) {
        const m = new Map<string, PollVoteRec>();
        for (const rec of v.votes) m.set(rec.uuid ?? rec.number ?? '', rec);
        pollVotes.set(v.id, m);
      }
      log.info('Signal poll state loaded', { polls: pollDefs.size });
    } catch (err) {
      log.info('Signal: poll state load failed', { err: String(err) });
    }
  }

  /** Register a poll we just created so inbound votes can be tallied + named. */
  function registerPoll(pollId: string, platformId: string, question: string, options: string[]): void {
    pollDefs.set(pollId, { platformId, question, options, createdAt: new Date().toISOString() });
    savePollState();
    writePollsWorkspaceFile();
  }

  function writePollsWorkspaceFile(): void {
    try {
      const polls = [...pollDefs.entries()].map(([pollId, def]) => {
        const votes = [...(pollVotes.get(pollId)?.values() ?? [])].map((v) => ({
          number: v.number,
          uuid: v.uuid,
          name: v.name,
          selected: v.optionIndexes.map((i) => def.options[i] ?? `#${i}`),
        }));
        // tally: option text → list of voters who currently have it selected.
        const tally: Record<string, Array<{ number?: string; uuid?: string; name?: string }>> = {};
        for (const opt of def.options) tally[opt] = [];
        for (const v of votes) {
          for (const opt of v.selected) {
            (tally[opt] ??= []).push({ number: v.number, uuid: v.uuid, name: v.name });
          }
        }
        return { pollId, chat: def.platformId, question: def.question, options: def.options, tally, voters: votes };
      });
      const chatsByFolderMap = chatsByFolder();
      for (const folder of signalWiredFolders()) {
        const dir = join(GROUPS_DIR, folder);
        if (!existsSync(dir)) continue;
        const chats = chatsByFolderMap.get(folder) ?? new Set<string>();
        const scoped = polls.filter((p) => chats.has(p.chat));
        const payload =
          JSON.stringify(
            {
              note: 'Polls this agent created and their current votes (per-voter LATEST choice; re-votes overwrite). `tally` maps each option to the voters who chose it; use voter `number`/`uuid` to act, e.g. create a group of everyone who chose an option.',
              polls: scoped,
            },
            null,
            2,
          ) + '\n';
        writeFileSync(join(dir, 'signal-polls.json'), payload);
      }
    } catch (err) {
      log.info('Signal: polls workspace write failed', { err: String(err) });
    }
  }

  function recordPollVote(envelope: SignalEnvelope, pv: NonNullable<SignalDataMessage['pollVote']>): void {
    const pollId = String(pv.targetSentTimestamp ?? '');
    const number = envelope.sourceNumber ?? undefined;
    const uuid = envelope.sourceUuid ?? envelope.source ?? undefined;
    const voterKey = uuid ?? number ?? '';
    if (!pollId || !voterKey) return;
    let votes = pollVotes.get(pollId);
    if (!votes) {
      votes = new Map();
      pollVotes.set(pollId, votes);
    }
    const existing = votes.get(voterKey);
    const voteCount = pv.voteCount ?? 0;
    // Latest vote wins (highest voteCount = most recent re-vote).
    if (!existing || voteCount >= existing.voteCount) {
      votes.set(voterKey, {
        number,
        uuid,
        name: envelope.sourceName?.trim() || undefined,
        optionIndexes: Array.isArray(pv.optionIndexes) ? pv.optionIndexes : [],
        voteCount,
      });
    }
    savePollState();
    writePollsWorkspaceFile();
    log.info('Signal poll vote', { pollId, voter: number ?? uuid, options: pv.optionIndexes ?? [] });
  }

  function signalWiredFolders(): Set<string> {
    const folders = new Set<string>();
    for (const mg of getMessagingGroupsByChannel('signal')) {
      for (const wiring of getMessagingGroupAgents(mg.id)) {
        const ag = getAgentGroup(wiring.agent_group_id);
        if (ag) folders.add(ag.folder);
      }
    }
    return folders;
  }

  // folder → set of Signal chat platform_ids that folder is wired to. The
  // inverse of foldersForPlatform: lets the directory/reactions writers scope
  // each workspace file to only the chats that agent actually handles, so
  // group rosters and reaction tallies don't leak across the shared Signal
  // identity. Contacts (name resolution) are deliberately NOT scoped through
  // this — that's shared knowledge with no chat provenance.
  function chatsByFolder(): Map<string, Set<string>> {
    const map = new Map<string, Set<string>>();
    for (const mg of getMessagingGroupsByChannel('signal')) {
      if (!mg.platform_id) continue;
      for (const wiring of getMessagingGroupAgents(mg.id)) {
        const ag = getAgentGroup(wiring.agent_group_id);
        if (!ag) continue;
        let set = map.get(ag.folder);
        if (!set) {
          set = new Set();
          map.set(ag.folder, set);
        }
        set.add(mg.platform_id);
      }
    }
    return map;
  }

  // Agent-group folders wired to ONE specific chat (for routing attachments
  // only to the agents that will actually handle that chat's messages).
  function foldersForPlatform(platformId: string): string[] {
    const mg = getMessagingGroupByPlatform('signal', platformId);
    if (!mg) return [];
    const folders: string[] = [];
    for (const wiring of getMessagingGroupAgents(mg.id)) {
      const ag = getAgentGroup(wiring.agent_group_id);
      if (ag) folders.push(ag.folder);
    }
    return folders;
  }

  /**
   * Copy a downloaded attachment from the host-only signal-cli data dir into
   * the mounted workspace of every agent wired to this chat, returning the
   * IN-CONTAINER path the agent can actually Read. The data dir is NOT
   * mounted into agent containers — handing over its host path (as the old
   * code did) gave the agent a reference to a file it could never open. The
   * group folder IS mounted at /workspace/agent, so stage there.
   */
  function stageAttachmentForChat(platformId: string, attachmentId: string, filename?: string): string | null {
    const folders = foldersForPlatform(platformId);
    if (folders.length === 0) return null; // no agent will handle this chat

    const safe = (filename || attachmentId).replace(/[^\w.\-]+/g, '_').slice(-100);
    const staged = `${attachmentId}-${safe}`;

    // Resolve the bytes to a real host file we can copy. Two sources:
    //  (a) host signal-cli: attachment already on disk at signalDataDir.
    //  (b) containerized daemon: pull it out via `docker cp` to a temp file.
    let hostSrc: string | null = null;
    let cleanup: string | null = null;
    const localPath = join(config.signalDataDir, 'attachments', attachmentId);
    if (existsSync(localPath)) {
      hostSrc = localPath;
    } else if (config.attachmentContainer) {
      const containerPath = `${config.attachmentContainerDir ?? '/var/lib/signal-cli'}/attachments/${attachmentId}`;
      const tmp = join(tmpdir(), `signal-att-${staged}`);
      try {
        execFileSync('docker', ['cp', `${config.attachmentContainer}:${containerPath}`, tmp], {
          stdio: 'ignore',
        });
        hostSrc = tmp;
        cleanup = tmp;
      } catch (err) {
        log.info('Signal: docker cp of attachment failed', { attachmentId, err: String(err) });
      }
    }
    if (!hostSrc) {
      log.info('Signal: attachment bytes unavailable', {
        attachmentId,
        triedLocal: localPath,
        container: config.attachmentContainer ?? null,
      });
      return null;
    }

    let copied = false;
    for (const folder of folders) {
      try {
        const dir = join(GROUPS_DIR, folder, 'incoming');
        mkdirSync(dir, { recursive: true });
        copyFileSync(hostSrc, join(dir, staged));
        copied = true;
      } catch (err) {
        log.info('Signal: attachment stage failed', { folder, attachmentId, err: String(err) });
      }
    }
    if (cleanup) {
      try {
        unlinkSync(cleanup);
      } catch {
        /* temp cleanup best-effort */
      }
    }
    // Path inside the container (group folder mounts at /workspace/agent).
    return copied ? `/workspace/agent/incoming/${staged}` : null;
  }

  /**
   * Transcribe an inbound voice note via the local whisper-asr sidecar
   * (WHISPER_URL, e.g. http://127.0.0.1:9000/asr). Pulls the audio bytes onto
   * the host (docker cp out of the containerized daemon, or the local data dir
   * for a host daemon) and POSTs them — the sidecar decodes (ffmpeg) and
   * transcribes (faster-whisper). Returns the text, or null when no sidecar is
   * configured / it fails (caller then falls back to surfacing the file).
   */
  async function transcribeVoiceNote(attachmentId: string, filename?: string): Promise<string | null> {
    const url = config.whisperUrl;
    if (!url) return null;

    let hostPath: string | null = null;
    let cleanup: string | null = null;
    const local = join(config.signalDataDir, 'attachments', attachmentId);
    if (existsSync(local)) {
      hostPath = local;
    } else if (config.attachmentContainer) {
      const containerPath = `${config.attachmentContainerDir ?? '/var/lib/signal-cli'}/attachments/${attachmentId}`;
      const tmp = join(tmpdir(), `signal-stt-${attachmentId}`);
      try {
        execFileSync('docker', ['cp', `${config.attachmentContainer}:${containerPath}`, tmp], { stdio: 'ignore' });
        hostPath = tmp;
        cleanup = tmp;
      } catch (err) {
        log.info('Signal: STT docker cp failed', { attachmentId, err: String(err) });
      }
    }
    if (!hostPath) return null;

    try {
      const bytes = readFileSync(hostPath);
      const form = new FormData();
      form.append('audio_file', new Blob([bytes]), filename || `${attachmentId}.ogg`);
      const endpoint = `${url}${url.includes('?') ? '&' : '?'}encode=true&task=transcribe&output=txt`;
      const res = await fetch(endpoint, { method: 'POST', body: form });
      if (!res.ok) {
        log.info('Signal: whisper sidecar non-ok response', { status: res.status });
        return null;
      }
      const text = (await res.text()).trim();
      return text || null;
    } catch (err) {
      log.info('Signal: whisper transcription failed', { attachmentId, err: String(err) });
      return null;
    } finally {
      if (cleanup) {
        try {
          unlinkSync(cleanup);
        } catch {
          /* best-effort */
        }
      }
    }
  }

  /**
   * Synthesize SUNG (or spoken) audio from text via the Bark sidecar
   * (config.barkUrl, returns ogg/opus). Returns the bytes ready to deliver as a
   * voice note, or null when no sidecar is configured or it fails. Bark is
   * CPU-bound and SLOW here — a short line can take a minute or two, so callers
   * run this off the agent's turn (host-side, in deliver()).
   */
  async function synthesizeSong(text: string, voice?: string): Promise<Buffer | null> {
    const url = config.barkUrl;
    if (!url) return null;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, voice: voice || undefined, sing: true }),
      });
      if (!res.ok) {
        log.info('Signal: bark sidecar non-ok response', { status: res.status });
        return null;
      }
      const ab = await res.arrayBuffer();
      log.info('Signal: bark synthesis done', {
        bytes: ab.byteLength,
        rtf: res.headers.get('x-bark-rtf'),
        genSeconds: res.headers.get('x-bark-gen-seconds'),
      });
      return Buffer.from(ab);
    } catch (err) {
      log.info('Signal: bark synthesis failed', { err: String(err) });
      return null;
    }
  }

  loadReactionTally();
  loadPollState();

  function applyReactionToTally(
    target: string,
    platformId: string,
    emoji: string,
    sender: string,
    remove: boolean,
  ): string {
    if (!target) return '';
    let entry = reactionTally.get(target);
    if (!entry) {
      entry = { platformId, byEmoji: new Map() };
      reactionTally.set(target, entry);
      if (reactionTally.size > 500) {
        const oldest = reactionTally.keys().next().value;
        if (oldest !== undefined) reactionTally.delete(oldest);
      }
    }
    let senders = entry.byEmoji.get(emoji);
    if (!senders) {
      senders = new Set();
      entry.byEmoji.set(emoji, senders);
    }
    if (remove) senders.delete(sender);
    else senders.add(sender);
    if (senders.size === 0) entry.byEmoji.delete(emoji);

    saveReactionTally();
    writeReactionsWorkspaceFile();

    const parts = [...entry.byEmoji.entries()]
      .filter(([, s]) => s.size > 0)
      .map(([e, s]) => (s.size > 1 ? `${e}×${s.size}` : e));
    return parts.length > 0 ? `reactions now: ${parts.join(' ')}` : 'no reactions remain';
  }

  // -- inbound handling --

  function handleNotification(method: string, params: unknown): void {
    if (method === 'receive') {
      const envelope = (params as any)?.envelope;
      if (envelope) {
        handleEnvelope(envelope).catch((err) => {
          log.error('Signal: error handling envelope', { err });
        });
      }
    }
  }

  async function handleEnvelope(envelope: SignalEnvelope): Promise<void> {
    if (!setup) return;

    // Sync messages (sent from another device)
    const syncSent = envelope.syncMessage?.sentMessage;
    if (syncSent) {
      const dest = (syncSent.destinationNumber ?? syncSent.destination ?? '').trim();
      // "Note to Self" — destination is our own account
      if (dest === config.account) {
        const text = (syncSent.message ?? '').trim();
        if (!text) return;
        const platformId = config.account;
        if (echoCache.isEcho(platformId, text)) return;
        const timestamp = syncSent.timestamp ? new Date(syncSent.timestamp).toISOString() : new Date().toISOString();

        setup.onMetadata(platformId, 'Note to Self', false);

        const msg: InboundMessage = {
          id: String(syncSent.timestamp ?? Date.now()),
          kind: 'chat',
          content: {
            text,
            sender: config.account,
            senderId: `signal:${config.account}`,
            senderName: 'Me',
            isFromMe: true,
            ...(syncSent.quote ? quoteToContent(syncSent.quote) : {}),
          },
          timestamp,
        };
        await setup.onInbound(platformId, null, msg);
        return;
      }
      // Other sync messages are our outbound — skip
      return;
    }

    // Edited message: a top-level editMessage wrapping the new content. Treat
    // it as a normal inbound message whose text is prefixed so the agent
    // knows to RE-PROCESS the earlier message (#targetSentTimestamp) rather
    // than read it as new. Unwrap and fall through the normal data-message path.
    let editedTargetTs: number | undefined;
    if (envelope.editMessage?.dataMessage) {
      editedTargetTs = envelope.editMessage.targetSentTimestamp;
      (envelope as { dataMessage?: SignalDataMessage }).dataMessage = envelope.editMessage.dataMessage;
    }

    const dataMessage = envelope.dataMessage;
    if (!dataMessage) return;

    // System / control events with no message text — handle before the
    // empty-content gate would silently drop them. All forwarded as bracketed
    // chat events (the host has no dedicated kind), same shape as reactions.
    {
      const sysSender = (envelope.sourceNumber ?? envelope.sourceUuid ?? envelope.source ?? '').trim();
      const sysName = (envelope.sourceName?.trim() || sysSender).trim();
      const sysGroupId = dataMessage.groupV2?.id ?? dataMessage.groupInfo?.groupId;
      const sysPlatformId = sysGroupId ? `group:${sysGroupId}` : sysSender;
      if (sysSender && envelope.sourceName?.trim()) observedNames.set(sysSender, envelope.sourceName.trim());

      const emitSystem = async (eventText: string): Promise<void> => {
        await setup!.onInbound(sysPlatformId, null, {
          id: String(dataMessage.timestamp ?? Date.now()),
          kind: 'chat',
          isMention: false,
          isGroup: Boolean(sysGroupId),
          content: { text: eventText, sender: sysSender, senderId: `signal:${sysSender}`, senderName: sysName },
          timestamp: dataMessage.timestamp ? new Date(dataMessage.timestamp).toISOString() : new Date().toISOString(),
        });
        log.info('Signal system event', { platformId: sysPlatformId, eventText });
      };

      if (dataMessage.pinMessage) {
        const t = dataMessage.pinMessage.targetSentTimestamp;
        await emitSystem(`[📌 ${sysName} pinned a message${t ? ` #${t}` : ''}]`);
        return;
      }
      if (dataMessage.unpinMessage) {
        const t = dataMessage.unpinMessage.targetSentTimestamp;
        await emitSystem(`[${sysName} unpinned a message${t ? ` #${t}` : ''}]`);
        return;
      }
      if (dataMessage.remoteDelete) {
        const t = dataMessage.remoteDelete.timestamp;
        await emitSystem(`[${sysName} deleted their message${t ? ` #${t}` : ''}]`);
        return;
      }
      if (sysGroupId && dataMessage.groupInfo?.type === 'UPDATE') {
        // Metadata/membership change carries no diff — compute one against the
        // last snapshot, refresh the directory, and describe what changed.
        const change = await describeGroupChange(sysGroupId);
        await emitSystem(`[${sysName} updated the group${change ? `: ${change}` : ''}]`);
        return;
      }
    }

    // Poll votes arrive as dataMessage.pollVote with no message text. Record the
    // tally + voter id into signal-polls.json (the agent reads it on demand) and
    // do NOT wake the agent — per-vote wakes would be spam.
    if (dataMessage.pollVote) {
      recordPollVote(envelope, dataMessage.pollVote);
      return;
    }

    // Reactions arrive as dataMessage.reaction with no message text — handle
    // them before the empty-content gate below would silently drop them.
    // The host has no dedicated reaction kind, so forward as a formatted
    // chat event the agent can interpret (mirrors how voice notes become
    // "[Voice: …]" lines).
    if (dataMessage.reaction?.emoji) {
      const reaction = dataMessage.reaction;
      const rEmoji = dataMessage.reaction.emoji;
      const rSender = (envelope.sourceNumber ?? envelope.sourceUuid ?? envelope.source ?? '').trim();
      if (!rSender) return;
      const rSenderName = (envelope.sourceName?.trim() || rSender).trim();
      const rGroupId = dataMessage.groupV2?.id ?? dataMessage.groupInfo?.groupId;
      const rPlatformId = rGroupId ? `group:${rGroupId}` : rSender;

      // Track adds AND removals so the event reports current state — the
      // agent can behave deterministically on reaction changes. Tally is
      // per-target-message and covers all observed reactions uniformly.
      if (envelope.sourceName?.trim()) observedNames.set(rSender, envelope.sourceName.trim());

      const target = String(reaction.targetSentTimestamp ?? '');
      // The reaction envelope names the target's author — cache it so the
      // agent can quote-reply/react to ANY reacted-to message (including its
      // own messages from before send-id tracking existed).
      if (target && reaction.targetAuthor) rememberReactionTarget(target, reaction.targetAuthor);
      const tally = applyReactionToTally(target, rPlatformId, rEmoji, rSender, reaction.isRemove === true);
      const verb = reaction.isRemove ? `removed their ${rEmoji} reaction from` : `reacted ${rEmoji} to`;
      // A reaction to the bot's own message addresses the bot — flag it as a
      // platform-confirmed mention so mention-mode wirings see it.
      const targetSelf = reaction.targetAuthor !== undefined && ownIds.has(reaction.targetAuthor);
      const targetNote = targetSelf ? 'your message' : `a message`;
      const text = `[${rSenderName} ${verb} ${targetNote}${target ? ` #${target}` : ''}${tally ? ` — ${tally}` : ''}]`;

      const rMsg: InboundMessage = {
        id: String(dataMessage.timestamp ?? Date.now()),
        kind: 'chat',
        isMention: targetSelf,
        isGroup: Boolean(rGroupId),
        content: {
          text,
          sender: rSender,
          senderId: `signal:${rSender}`,
          senderName: rSenderName,
        },
        timestamp: dataMessage.timestamp ? new Date(dataMessage.timestamp).toISOString() : new Date().toISOString(),
      };
      await setup.onInbound(rPlatformId, null, rMsg);
      log.info('Signal reaction received', {
        platformId: rPlatformId,
        emoji: reaction.emoji,
        remove: reaction.isRemove === true,
      });
      return;
    }

    const rawText = (dataMessage.message ?? '').trim();
    const text = rawText ? resolveMentions(rawText, dataMessage.mentions) : '';

    const audioAttachment = dataMessage.attachments?.find((a) => a.contentType?.startsWith('audio/') && a.id);
    const imageAttachments = dataMessage.attachments?.filter((a) => a.contentType?.startsWith('image/') && a.id) ?? [];
    // Everything else with a downloaded id — video, pdf, documents, etc.
    // signal-cli auto-downloads attachments into the data dir keyed by id.
    const otherAttachments =
      dataMessage.attachments?.filter(
        (a) => a.id && !a.contentType?.startsWith('image/') && !(a === audioAttachment),
      ) ?? [];
    const hasVoice = !text && !!audioAttachment;

    if (!text && !hasVoice && imageAttachments.length === 0 && otherAttachments.length === 0) return;

    const sender = (envelope.sourceNumber ?? envelope.sourceUuid ?? envelope.source ?? '').trim();
    if (!sender) return;

    const senderName = (envelope.sourceName?.trim() || sender).trim();

    // Modern Signal groups use groupV2; legacy groupInfo.groupId is the
    // pre-V2 fallback. Without the V2 read, V2-only groups appear as DMs
    // because `groupInfo` is undefined.
    const groupInfo = dataMessage.groupInfo;
    const groupId = dataMessage.groupV2?.id ?? groupInfo?.groupId;
    const isGroup = Boolean(groupId);

    const platformId = isGroup ? `group:${groupId}` : sender;

    if (text && echoCache.isEcho(platformId, text)) {
      log.debug('Signal: skipping echo', { platformId });
      return;
    }
    const timestamp = dataMessage.timestamp ? new Date(dataMessage.timestamp).toISOString() : new Date().toISOString();

    // Resolve the friendliest available name: the event's own groupName (only
    // present on group UPDATE events), else the real name from the directory
    // snapshot (seeded from listGroups on connect + every ~10 min), else a
    // short id placeholder. This is what gets persisted as the messaging group
    // name — so approval cards etc. name the group instead of "a signal channel".
    const snapshotName = isGroup ? groupSnapshots.get(groupId ?? '')?.name : undefined;
    const chatName = groupInfo?.groupName || snapshotName || (isGroup ? `Group ${groupId?.slice(0, 8)}` : senderName);

    setup.onMetadata(platformId, chatName, isGroup);

    // Open question(s) for this chat? Replies resolve the queue HEAD (strict
    // FIFO — predictable when several approvals stack up). A matched reply
    // becomes an onAction payload (same as a button click on rich
    // platforms); anything else falls through as a normal message and the
    // queue is untouched. After answering, the next card is re-prompted.
    const queue = text ? pendingQuestionsByChat.get(platformId) : undefined;
    const head = queue?.[0];
    if (queue && head) {
      const reply = text.trim().toLowerCase();
      const idx = Number(reply);
      let selected: { label: string; value: string; selectedLabel?: string } | undefined;
      if (Number.isInteger(idx) && idx >= 1 && idx <= head.options.length) {
        selected = head.options[idx - 1];
      } else {
        selected = head.options.find((o) => o.label.toLowerCase() === reply || o.value.toLowerCase() === reply);
      }
      if (selected) {
        queue.shift();
        if (queue.length === 0) pendingQuestionsByChat.delete(platformId);
        setup.onAction(head.questionId, selected.value, `signal:${sender}`);
        log.info('Signal question answered', {
          platformId,
          questionId: head.questionId,
          value: selected.value,
          remaining: queue.length,
        });
        // Feedback for the consumed reply — rich platforms flip the card
        // button to its selectedLabel; the text emulation must do the same
        // or the answer disappears into silence (read receipt included,
        // since this return skips the normal inbound path below).
        void sendReadReceipt(sender, dataMessage.timestamp);
        void sendText(platformId, selected.selectedLabel ?? `✅ ${selected.label}`);
        if (queue[0]) {
          void sendText(platformId, `Next pending request:\n\n${renderCardText(queue[0], queue.length - 1)}`);
        }
        return;
      }
    }

    let content = text;

    // All inbound attachments are staged into the agent's mounted workspace via
    // stageAttachmentForChat (docker-cp out of the daemon container — the
    // signal-cli data dir is host-only / inside the daemon), then referenced by
    // their in-container path and surfaced in the structured `attachments` array.
    const attachmentRefs: Array<{ path: string; contentType: string }> = [];

    // Voice notes / audio — same staging as everything else. (Previously this
    // read config.signalDataDir directly, which never exists on a containerized
    // daemon, so voice messages silently never reached the agent — exactly the
    // gap the image path's docker-cp fix already closed.) Transcription (STT)
    // is a separate, not-yet-wired concern; the agent gets the audio file.
    if (audioAttachment?.id) {
      // Stage the audio (so the agent can access the original file) AND try
      // local STT (whisper sidecar). If transcription works, the spoken words
      // become the message text; otherwise fall back to surfacing the file.
      const staged = stageAttachmentForChat(platformId, audioAttachment.id, audioAttachment.filename);
      if (staged) attachmentRefs.push({ path: staged, contentType: audioAttachment.contentType || 'audio/ogg' });
      const transcript = await transcribeVoiceNote(audioAttachment.id, audioAttachment.filename);
      if (transcript) {
        const line = `[Voice note transcript: ${transcript}]`;
        content = content ? `${content}\n${line}` : line;
        log.info('Signal: voice transcribed', { platformId, chars: transcript.length });
      } else if (staged) {
        const voiceLine = `[Voice: ${staged}]`;
        content = content ? `${content}\n${voiceLine}` : voiceLine;
        log.info('Signal: voice staged (no transcript)', { platformId, attachmentId: audioAttachment.id, staged });
      } else {
        const note = '[Voice message — file could not be retrieved]';
        content = content ? `${content}\n${note}` : note;
        log.info('Signal: voice attachment unavailable', { platformId, attachmentId: audioAttachment.id });
      }
    }

    // Image attachments — emit `[Image: <path>]` lines so vision-capable models
    // (and the agent's Read tool) can pick them up.
    for (const img of imageAttachments) {
      const staged = stageAttachmentForChat(platformId, img.id!, img.filename);
      if (!staged) continue;
      const imageLine = `[Image: ${staged}]`;
      content = content ? `${content}\n${imageLine}` : imageLine;
      attachmentRefs.push({ path: staged, contentType: img.contentType || 'image/jpeg' });
    }
    // Non-image media: stage + surface the container path and type/filename so
    // the agent can Read (or otherwise handle) the file.
    for (const att of otherAttachments) {
      const staged = stageAttachmentForChat(platformId, att.id!, att.filename);
      if (!staged) continue;
      const label = att.filename || att.contentType || 'file';
      const line = `[File: ${label} — ${staged}]`;
      content = content ? `${content}\n${line}` : line;
      attachmentRefs.push({ path: staged, contentType: att.contentType || 'application/octet-stream' });
    }

    // Platform-confirmed mention semantics: a group message mentions the bot
    // when a structured mention targets any of our identifiers (number, PNI,
    // ACI); every DM addresses the bot by definition (mirrors the Chat SDK
    // bridge's onDirectMessage behavior). This unlocks engage_mode=mention
    // and the channel-registration (new group onboarding) gate on Signal.
    const mentionsSelf = (dataMessage.mentions ?? []).some(
      (m) => (m.number !== undefined && ownIds.has(m.number)) || (m.uuid !== undefined && ownIds.has(m.uuid)),
    );
    if ((dataMessage.mentions?.length ?? 0) > 0) {
      log.info('Signal mentions seen', {
        platformId,
        mentions: (dataMessage.mentions ?? []).map((m) => m.uuid ?? m.number ?? '?').join(','),
        mentionsSelf,
      });
    }

    // If this was an attachment-only message and staging produced nothing
    // (e.g. chat not wired to any agent), there's nothing to deliver.
    if (!content.trim() && !dataMessage.quote) return;

    // Edited message: mark it so the agent treats it as a DELTA against the
    // original (already in the conversation) and its own prior reply, rather
    // than a fresh statement. See the "Edited messages" instruction.
    if (editedTargetTs !== undefined) {
      content = `[The sender edited an earlier message — updated version:] ${content}`;
    }

    const msg: InboundMessage = {
      id: String(dataMessage.timestamp ?? Date.now()),
      kind: 'chat',
      isMention: isGroup ? mentionsSelf : true,
      isGroup,
      content: {
        text: content,
        sender,
        senderId: `signal:${sender}`,
        senderName,
        ...(attachmentRefs.length > 0 ? { attachments: attachmentRefs } : {}),
        ...(dataMessage.quote ? quoteToContent(dataMessage.quote) : {}),
      },
      timestamp,
    };
    await setup.onInbound(platformId, null, msg);
    rememberReactionTarget(msg.id, sender);
    if (envelope.sourceName?.trim()) observedNames.set(sender, envelope.sourceName.trim());

    // Read receipt once the message is forwarded to the host — the bot has
    // genuinely ingested it (groups included: every group message is read
    // even when engagement doesn't fire). Receipts are addressed to the
    // sender directly; in groups that's their UUID (sealed sender).
    void sendReadReceipt(sender, dataMessage.timestamp);

    log.info('Signal message received', { platformId, sender: senderName });
  }

  /**
   * Build the `replyTo` object the agent-runner formatter expects (see
   * `container/agent-runner/src/formatter.ts:formatReplyContext`). The
   * formatter requires both `sender` and `text` to render the
   * `<quoted_message>` block; absent either, it omits the block entirely.
   *
   * The previous shape (`replyToSenderName` / `replyToMessageContent` /
   * `replyToMessageId` flat keys) did not match the formatter contract, so
   * quote-reply context was silently dropped end-to-end.
   */
  function quoteToContent(quote: SignalQuote): Record<string, unknown> {
    const sender = quote.authorName || quote.authorNumber || quote.author || quote.authorUuid || 'someone';
    const text = quote.text || '';
    return {
      replyTo: {
        id: quote.id ? String(quote.id) : undefined,
        sender,
        text,
      },
    };
  }

  // Last-seen group metadata, for diffing UPDATE events into a description.
  const groupSnapshots = new Map<string, { name: string; description: string; memberIds: Set<string> }>();

  async function describeGroupChange(groupId: string): Promise<string> {
    if (!connected || !tcp) return '';
    try {
      const res = (await tcp.rpc('listGroups', { account: config.account, groupId })) as Array<Record<string, unknown>>;
      const g = res?.[0];
      if (!g) return '';
      const name = (g.name as string) ?? '';
      const description = (g.description as string) ?? '';
      const memberIds = new Set(
        (((g.members ?? []) as Array<Record<string, unknown>>) || [])
          .map((m) => (m.uuid as string) ?? (m.number as string) ?? '')
          .filter(Boolean),
      );

      const prev = groupSnapshots.get(groupId);
      groupSnapshots.set(groupId, { name, description, memberIds });
      void writeSignalDirectory(); // membership/desc changed → refresh the file

      if (!prev) return ''; // first sighting — nothing to diff against
      const parts: string[] = [];
      if (prev.name !== name) parts.push(`renamed to "${name}"`);
      if (prev.description !== description) parts.push('description changed');
      const joined = [...memberIds].filter((m) => !prev.memberIds.has(m)).length;
      const left = [...prev.memberIds].filter((m) => !memberIds.has(m)).length;
      if (joined) parts.push(`${joined} member${joined > 1 ? 's' : ''} joined`);
      if (left) parts.push(`${left} member${left > 1 ? 's' : ''} left`);
      return parts.join(', ');
    } catch (err) {
      log.info('Signal: describeGroupChange failed', { groupId, err: String(err) });
      return '';
    }
  }

  /**
   * Write signal-directory.json into the workspace of every agent group
   * wired to a Signal chat: groups (name, description, members with admin
   * flags) plus contacts with resolved profile names. Agents read it with
   * their file tools — no new tool surface, no raw daemon access from
   * containers. Refreshed on connect and every ~10 minutes.
   */
  async function writeSignalDirectory(): Promise<void> {
    if (!connected || !tcp) return;
    try {
      const groupsRaw = (await tcp.rpc('listGroups', { account: config.account })) as Array<Record<string, unknown>>;
      const contactsRaw = (await tcp.rpc('listContacts', { account: config.account })) as Array<
        Record<string, unknown>
      >;

      const names = new Map<string, string>(observedNames);
      const contacts = (contactsRaw ?? []).map((c) => {
        const profile = (c.profile ?? {}) as Record<string, unknown>;
        const name = [profile.givenName, profile.familyName].filter(Boolean).join(' ') || (c.name as string) || null;
        const uuid = (c.uuid as string) || null;
        const number = (c.number as string) || null;
        if (name && uuid) names.set(uuid, name);
        if (name && number) names.set(number, name);
        return { uuid, number, name };
      });

      const groups = (groupsRaw ?? [])
        .filter((g) => g.isMember === true)
        .map((g) => ({
          id: (g.id as string) ?? null,
          name: (g.name as string) ?? null,
          description: (g.description as string) ?? null,
          members: (((g.members ?? []) as Array<Record<string, unknown>>) || []).map((m) => {
            // Our own membership entry carries our ACI — the identity group
            // mentions reference. Harvest it for mention-of-self detection.
            if (m.number === config.account && typeof m.uuid === 'string' && !ownIds.has(m.uuid)) {
              ownIds.add(m.uuid);
              log.info('Signal own ACI harvested from group membership', { aci: m.uuid });
            }
            return {
              uuid: (m.uuid as string) ?? null,
              number: (m.number as string) ?? null,
              name: names.get((m.uuid as string) ?? '') ?? names.get((m.number as string) ?? '') ?? null,
              isAdmin: m.isAdmin === true,
            };
          }),
        }));

      // Seed snapshots so the first post-refresh group UPDATE has a baseline
      // to diff against (describeGroupChange updates these on each event).
      for (const g of groups) {
        if (!g.id) continue;
        groupSnapshots.set(g.id, {
          name: g.name ?? '',
          description: g.description ?? '',
          memberIds: new Set(g.members.map((m) => m.uuid ?? m.number ?? '').filter(Boolean)),
        });
      }

      // Per-chat scoping: each folder sees only the groups for the chats it is
      // wired to (provenance hidden across the shared identity), but the full
      // contacts list — shared name-resolution knowledge that carries no chat
      // origin. generatedAt is computed once so every folder's file agrees.
      const generatedAt = new Date().toISOString();
      const chatsByFolderMap = chatsByFolder();
      const folders = signalWiredFolders();
      for (const folder of folders) {
        const dir = join(GROUPS_DIR, folder);
        if (!existsSync(dir)) continue;
        const chats = chatsByFolderMap.get(folder) ?? new Set<string>();
        const scopedGroups = groups.filter((g) => g.id && chats.has(`group:${g.id}`));
        const payload =
          JSON.stringify(
            {
              generatedAt,
              account: config.account,
              note: 'Written by the Signal adapter; refreshed ~10 min. Groups are scoped to the chats this agent is wired to; contacts are the full shared address book. Names are Signal profile names. Signal has no pinned messages.',
              groups: scopedGroups,
              contacts,
            },
            null,
            2,
          ) + '\n';
        writeFileSync(join(dir, 'signal-directory.json'), payload);
      }
      log.info('Signal directory written', {
        folders: [...folders].join(','),
        groups: groups.length,
        contacts: contacts.length,
      });
    } catch (err) {
      log.info('Signal: directory write failed', { err: String(err) });
    }
  }

  // -- group ops (consumer-agnostic primitives) --

  /**
   * Create a new Signal group and return its groupId (the bare id, not the
   * `group:` platformId). The creating account (this bot) is automatically a
   * member and admin — that is signal-cli/Signal behavior, no extra call.
   *
   * Deliberately a plain primitive with NO LLM/agent coupling: the agent path
   * (create_group delivery action below) is just one caller. A future
   * **non-LLM** Signal consumer — a bot that programmatically creates/configures
   * channels without processing their comms — can call this (or the Signal
   * Gateway equivalent) directly. Exposed on the adapter object as `createGroup`.
   *
   * ⚠️ VERIFY ON SERV: signal-cli's `updateGroup` creates a group when given a
   * `name` and no `groupId`, returning the new id. The exact return shape /
   * field name (`groupId` vs nested) must be confirmed against the running
   * signal-cli (read UpdateGroupCommand / Json output in source) before relying
   * on this in production — signal-cli field names are not guessable.
   */
  async function createGroup(name: string, members: string[] = []): Promise<string | null> {
    if (!connected || !tcp) return null;
    const params: Record<string, unknown> = { name };
    if (members.length > 0) params.members = members;
    if (config.account) params.account = config.account;
    try {
      const res = (await tcp.rpc('updateGroup', params)) as { groupId?: string; id?: string } | string | undefined;
      const groupId = typeof res === 'string' ? res : (res?.groupId ?? res?.id);
      if (!groupId) {
        log.info('Signal: createGroup returned no groupId', { name, res: JSON.stringify(res) });
        return null;
      }
      log.info('Signal group created', { name, groupId, members: members.length });
      return groupId;
    } catch (err) {
      log.info('Signal: createGroup failed', { name, err: String(err) });
      return null;
    }
  }

  /**
   * Add and/or remove (kick) members of an existing Signal group. Consumer-
   * agnostic primitive (see createGroup). Exposed on the adapter as
   * `updateGroupMembers`.
   *
   * ⚠️ VERIFY ON SERV: signal-cli JSON-RPC `updateGroup` adds via `members` and
   * removes via `removeMembers` (the `-m`/`-r` CLI flags). `members` is
   * confirmed (create_group works); `removeMembers` is the standard plural —
   * confirm on first kick (fails loudly otherwise).
   */
  /**
   * General group mutation via signal-cli `updateGroup` — name, description,
   * membership, admin roles, and bans. The single primitive all group-settings
   * ops route through; `updateGroupMembers` delegates here. Consumer-agnostic
   * (LLM path + any non-LLM consumer); exposed on the adapter.
   *
   * ───────────────────────────────────────────────────────────────────────────
   * ⛔ MEMBER LABEL IS NOT TO BE IMPLEMENTED HERE — DO NOT ADD `memberLabel` /
   *    `memberLabelEmoji` TO THIS PRIMITIVE OR TO ANY LLM-FACING TOOL.
   *
   * signal-cli's `updateGroup` DOES accept `--member-label`/`--member-label-emoji`,
   * but the member label is deliberately OFF-LIMITS to the agent. It is the
   * external authority's honest, out-of-band signal of whether an LLM is wired
   * to a channel (set by the signal-gateway label sync — see signal-group-ops).
   * If the LLM could set its own label it could lie about being an AI; keeping
   * the capability entirely outside the agent's reach is what makes the label
   * trustworthy. The guard below strips these keys if they ever appear.
   * ───────────────────────────────────────────────────────────────────────────
   *
   * ⚠️ VERIFY ON SERV (field names not guessable): adds via `members`
   * (confirmed working), removes via `removeMembers`, admins via `admins`,
   * demote via `removeAdmins`, plus `name`, `description`, `ban`, `unban`.
   * Fails loudly if any name is off.
   */
  async function updateGroupSettings(
    platformId: string,
    fields: {
      name?: string;
      description?: string;
      addMembers?: string[];
      removeMembers?: string[];
      admins?: string[];
      removeAdmins?: string[];
      ban?: string[];
      unban?: string[];
      avatar?: string;
      link?: 'enabled' | 'enabled-with-approval' | 'disabled';
      resetLink?: boolean;
    },
  ): Promise<boolean> {
    if (!connected || !tcp || !platformId.startsWith('group:')) return false;
    const params: Record<string, unknown> = { groupId: platformId.slice('group:'.length) };
    const list = (v?: string[]) => (v ?? []).filter((x) => typeof x === 'string' && x.length > 0);
    if (typeof fields.name === 'string' && fields.name.length > 0) params.name = fields.name;
    if (typeof fields.description === 'string') params.description = fields.description;
    // avatar is a path on the DAEMON's filesystem (caller is responsible for
    // docker-cp'ing the image in first when the daemon is containerized).
    if (typeof fields.avatar === 'string' && fields.avatar.length > 0) params.avatar = fields.avatar;
    // Group invite link: `link` sets the state (verified live: JSON-RPC param
    // `link` with the same enum strings as the CLI); `resetLink` regenerates it.
    if (fields.link) params.link = fields.link;
    if (fields.resetLink) params.resetLink = true;
    // ⛔ INVARIANT: never forward a member label. The label is owned by an
    // external authority (it tells humans whether an LLM is connected); the
    // agent must not be able to set it. Strip defensively in case a future
    // change ever threads these keys through `fields`.
    delete (params as Record<string, unknown>).memberLabel;
    delete (params as Record<string, unknown>).memberLabelEmoji;
    if (list(fields.addMembers).length) params.members = list(fields.addMembers);
    if (list(fields.removeMembers).length) params.removeMembers = list(fields.removeMembers);
    if (list(fields.admins).length) params.admins = list(fields.admins);
    if (list(fields.removeAdmins).length) params.removeAdmins = list(fields.removeAdmins);
    if (list(fields.ban).length) params.ban = list(fields.ban);
    if (list(fields.unban).length) params.unban = list(fields.unban);
    if (Object.keys(params).length <= 1) return false; // only groupId → nothing to change
    if (config.account) params.account = config.account;
    try {
      await tcp.rpc('updateGroup', params);
      log.info('Signal group updated', {
        platformId,
        fields: Object.keys(params).filter((k) => k !== 'groupId' && k !== 'account'),
      });
      return true;
    } catch (err) {
      log.info('Signal: updateGroupSettings failed', { platformId, err: String(err) });
      return false;
    }
  }

  async function updateGroupMembers(platformId: string, ops: { add?: string[]; remove?: string[] }): Promise<boolean> {
    return updateGroupSettings(platformId, { addMembers: ops.add, removeMembers: ops.remove });
  }

  /**
   * Read a group's avatar via signal-cli `getAvatar`. Returns the raw image
   * bytes, or null if the group has no avatar (signal-cli answers a structured
   * "Could not find avatar" error in that case — treated as "none", not a
   * failure) or the fetch fails. `getAvatar` returns the image as base64 in a
   * `{ data }` field; `listGroups` carries no avatar info, so this is the only
   * read path.
   */
  async function getGroupAvatarBytes(platformId: string): Promise<Buffer | null> {
    if (!connected || !tcp || !platformId.startsWith('group:')) return null;
    const params: Record<string, unknown> = { groupId: platformId.slice('group:'.length) };
    if (config.account) params.account = config.account;
    try {
      const res = (await tcp.rpc('getAvatar', params)) as { data?: string } | undefined;
      if (res && typeof res.data === 'string' && res.data.length > 0) {
        return Buffer.from(res.data, 'base64');
      }
      return null;
    } catch (err) {
      log.info('Signal: getAvatar returned no avatar', { platformId, err: String(err) });
      return null;
    }
  }

  /**
   * Write avatar bytes into the `incoming/` dir of every agent folder wired to
   * this chat (mounted at /workspace/agent), returning the in-container path the
   * agent can Read. Mirrors stageAttachmentForChat but for host-held bytes.
   */
  function stageAvatarBytes(platformId: string, bytes: Buffer): string | null {
    const folders = foldersForPlatform(platformId);
    if (folders.length === 0) return null;
    const staged = `${platformId
      .slice('group:'.length)
      .replace(/[^\w.\-]+/g, '_')
      .slice(-40)}-avatar.jpg`;
    let copied = false;
    for (const folder of folders) {
      try {
        const dir = join(GROUPS_DIR, folder, 'incoming');
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, staged), bytes);
        copied = true;
      } catch (err) {
        log.info('Signal: avatar stage failed', { folder, err: String(err) });
      }
    }
    return copied ? `/workspace/agent/incoming/${staged}` : null;
  }

  /**
   * Set a group's avatar from outbound file bytes (the agent's
   * `set_group_avatar` tool delivers the image via the outbox). The `updateGroup`
   * RPC reads the avatar path from the DAEMON's filesystem, so on a containerized
   * daemon the image is docker-cp'd in first (mirror of sendAttachments).
   */
  async function sendGroupAvatar(platformId: string, files: { filename: string; data: Buffer }[]): Promise<void> {
    if (!connected || !tcp || !platformId.startsWith('group:')) return;
    if (files.length === 0) {
      log.info('Signal: setAvatar dropped — no image bytes', { platformId });
      return;
    }
    const file = files[0];
    const safeName = file.filename.replace(/[/\\\0]/g, '_');
    const tempPath = join(
      tmpdir(),
      `signal-avatar-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`,
    );
    writeFileSync(tempPath, file.data);
    const container = config.attachmentContainer;
    let rpcPath = tempPath;
    let containerPath: string | null = null;
    if (container) {
      containerPath = `/tmp/${basename(tempPath)}`;
      try {
        execFileSync('docker', ['cp', tempPath, `${container}:${containerPath}`], { stdio: 'ignore' });
        rpcPath = containerPath;
      } catch (err) {
        log.error('Signal: docker cp of avatar failed', { platformId, err: String(err) });
      }
    }
    try {
      const ok = await updateGroupSettings(platformId, { avatar: rpcPath });
      log.info('Signal group avatar set', { platformId, ok });
    } finally {
      try {
        unlinkSync(tempPath);
      } catch {
        /* best-effort */
      }
      // Defer the daemon-side rm: the avatar upload (for distribution to other
      // members) is async after the RPC returns; deleting now would race it and
      // the change distributes as "removed". See deferDaemonTmpCleanup.
      deferDaemonTmpCleanup(container, containerPath ? [containerPath] : []);
    }
  }

  /**
   * Read a group's invite link via `listGroups` (no dedicated get-link RPC).
   * Returns the https://signal.group/... URL, or null when the link is
   * disabled / not provisioned. `listGroups` is the only source — the field is
   * `groupInviteLink`.
   */
  async function getGroupInviteLink(platformId: string): Promise<string | null> {
    if (!connected || !tcp || !platformId.startsWith('group:')) return null;
    const groupId = platformId.slice('group:'.length);
    try {
      const params: Record<string, unknown> = {};
      if (config.account) params.account = config.account;
      const groups = (await tcp.rpc('listGroups', params)) as
        | Array<{ id?: string; groupInviteLink?: string }>
        | undefined;
      const g = Array.isArray(groups) ? groups.find((x) => x.id === groupId) : undefined;
      return g && typeof g.groupInviteLink === 'string' && g.groupInviteLink.length > 0 ? g.groupInviteLink : null;
    } catch (err) {
      log.info('Signal: getGroupInviteLink failed', { platformId, err: String(err) });
      return null;
    }
  }

  /**
   * Tear down a group as far as Signal allows: kick every other member, then
   * quit and purge our local copy. Signal has NO force-delete (a group lives as
   * long as any member remains), so "delete" = empty it + leave. Order matters:
   * remove others FIRST so we're the last member when we quit — that sidesteps
   * the "last admin must hand off (--admin)" rule, since there's no one left to
   * hand to. Returns a human summary for the agent notification.
   */
  async function deleteGroupTeardown(platformId: string): Promise<{ ok: boolean; detail: string }> {
    if (!connected || !tcp || !platformId.startsWith('group:')) return { ok: false, detail: 'not a group destination' };
    const groupId = platformId.slice('group:'.length);

    // 1. Enumerate other members (exclude ourselves by number and known ACIs).
    let others: string[] = [];
    try {
      const groups = (await tcp.rpc('listGroups', { account: config.account, groupId })) as Array<
        Record<string, unknown>
      >;
      const g = Array.isArray(groups) ? groups.find((x) => x.id === groupId) : undefined;
      const members = ((g?.members ?? []) as Array<{ number?: string; uuid?: string }>) || [];
      others = members
        .map((m) => m.number || m.uuid || '')
        .filter((id) => id && id !== config.account && !ownIds.has(id));
    } catch (err) {
      log.info('Signal: deleteGroup member enumeration failed', { platformId, err: String(err) });
    }

    // 2. Kick everyone else (best-effort — a failure here still lets us leave).
    if (others.length > 0) {
      await updateGroupSettings(platformId, { removeMembers: others });
    }

    // 3. Leave and purge local data. `delete: true` ⇄ signal-cli `--delete`.
    try {
      const params: Record<string, unknown> = { groupId, delete: true };
      if (config.account) params.account = config.account;
      await tcp.rpc('quitGroup', params);
    } catch (err) {
      return { ok: false, detail: `removed ${others.length} member(s) but quitGroup failed: ${String(err)}` };
    }
    return { ok: true, detail: `removed ${others.length} member(s), left the group, and purged the local copy` };
  }

  /**
   * Leave a group WITHOUT tearing it down: the bot quits and purges its local
   * copy; remaining members keep the group among themselves. If the bot is the
   * SOLE admin and others remain, Signal blocks the leave until admin is handed
   * off — so we promote the first other member via quitGroup's `admin` param.
   */
  async function leaveGroup(platformId: string): Promise<{ ok: boolean; detail: string }> {
    if (!connected || !tcp || !platformId.startsWith('group:')) return { ok: false, detail: 'not a group destination' };
    const groupId = platformId.slice('group:'.length);
    let handoff: string[] = [];
    try {
      const groups = (await tcp.rpc('listGroups', { account: config.account, groupId })) as Array<
        Record<string, unknown>
      >;
      const g = Array.isArray(groups) ? groups.find((x) => x.id === groupId) : undefined;
      const members = ((g?.members ?? []) as Array<{ number?: string; uuid?: string }>) || [];
      const others = members.filter((m) => {
        const id = m.number || m.uuid || '';
        return id && id !== config.account && !ownIds.has(id);
      });
      const admins = ((g?.admins ?? []) as Array<{ number?: string; uuid?: string }>) || [];
      const selfIsAdmin = admins.some((a) => a.number === config.account || (!!a.uuid && ownIds.has(a.uuid)));
      const otherAdmins = admins.filter((a) => a.number !== config.account && !(!!a.uuid && ownIds.has(a.uuid)));
      // Hand off only when we're the LAST admin and there's someone to hand to.
      if (selfIsAdmin && otherAdmins.length === 0 && others.length > 0) {
        const id = others[0].number || others[0].uuid;
        if (id) handoff = [id];
      }
    } catch (err) {
      log.info('Signal: leaveGroup admin check failed', { platformId, err: String(err) });
    }
    try {
      const params: Record<string, unknown> = { groupId, delete: true };
      if (config.account) params.account = config.account;
      if (handoff.length) params.admin = handoff;
      await tcp.rpc('quitGroup', params);
    } catch (err) {
      return { ok: false, detail: `quitGroup failed: ${String(err)}` };
    }
    return { ok: true, detail: handoff.length ? 'handed off admin and left the group' : 'left the group' };
  }

  /**
   * Drop a messaging group from NanoClaw: its wirings, the auto-created
   * addressing destinations, and the row itself — so a torn-down group stops
   * appearing as a live destination. Best-effort; logs but never throws.
   */
  function unwireMessagingGroup(messagingGroupId: string): void {
    try {
      for (const w of getMessagingGroupAgents(messagingGroupId)) {
        const dest = getDestinationByTarget(w.agent_group_id, 'channel', messagingGroupId);
        if (dest) deleteDestination(w.agent_group_id, dest.local_name);
        deleteMessagingGroupAgent(w.id);
      }
      deleteMessagingGroup(messagingGroupId);
    } catch (err) {
      log.info('Signal: unwireMessagingGroup failed', { messagingGroupId, err: String(err) });
    }
  }

  /** Build + insert an inbound notification to the calling agent's session. */
  function notifyAgent(inDb: Parameters<DeliveryActionHandler>[2], text: string): void {
    try {
      insertMessage(inDb, {
        id: randomUUID(),
        kind: 'chat',
        timestamp: new Date().toISOString(),
        platformId: null,
        channelType: null,
        threadId: null,
        content: JSON.stringify({ text }),
        processAfter: null,
        recurrence: null,
      });
    } catch (err) {
      log.info('Signal: agent notify failed', { err: String(err) });
    }
  }

  const handleUpdateGroupMembers: DeliveryActionHandler = async (content, _session, inDb) => {
    const platformId = typeof content.platformId === 'string' ? content.platformId : '';
    const add = (Array.isArray(content.add) ? content.add : []).filter(
      (m): m is string => typeof m === 'string' && m.length > 0,
    );
    const remove = (Array.isArray(content.remove) ? content.remove : []).filter(
      (m): m is string => typeof m === 'string' && m.length > 0,
    );
    if (!platformId.startsWith('group:')) {
      notifyAgent(inDb, '⚠️ update_group_members: the target must be a group destination.');
      return;
    }
    if (add.length === 0 && remove.length === 0) {
      notifyAgent(inDb, '⚠️ update_group_members: specify at least one member to add or remove.');
      return;
    }
    const ok = await updateGroupMembers(platformId, { add, remove });
    if (!ok) {
      notifyAgent(inDb, `⚠️ Could not update members of ${platformId} (signal-cli rejected it).`);
      return;
    }
    const parts: string[] = [];
    if (add.length > 0) parts.push(`added ${add.length}`);
    if (remove.length > 0) parts.push(`removed ${remove.length}`);
    notifyAgent(inDb, `✅ Updated group ${platformId}: ${parts.join(', ')}.`);
  };

  const handleUpdateGroup: DeliveryActionHandler = async (content, _session, inDb) => {
    const platformId = typeof content.platformId === 'string' ? content.platformId : '';
    if (!platformId.startsWith('group:')) {
      notifyAgent(inDb, '⚠️ update_group: the target must be a group destination.');
      return;
    }
    // ⛔ Member label is owned by an external authority and is NOT settable by
    // the agent (see updateGroupSettings banner). The tool exposes no such
    // field, so this only fires on a hand-crafted message — refuse loudly.
    if ('memberLabel' in content || 'memberLabelEmoji' in content) {
      log.info('Signal: refused agent attempt to set member label', { platformId });
      notifyAgent(
        inDb,
        '⛔ The member label is set by an external authority to reflect whether an AI is connected — it is not something you can change.',
      );
      return;
    }
    const strList = (v: unknown): string[] | undefined =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : undefined;
    const link =
      content.link === 'enabled' || content.link === 'enabled-with-approval' || content.link === 'disabled'
        ? (content.link as 'enabled' | 'enabled-with-approval' | 'disabled')
        : undefined;
    const fields = {
      name: typeof content.name === 'string' ? content.name : undefined,
      description: typeof content.description === 'string' ? content.description : undefined,
      admins: strList(content.addAdmins),
      removeAdmins: strList(content.removeAdmins),
      ban: strList(content.ban),
      unban: strList(content.unban),
      link,
      resetLink: content.resetLink === true ? true : undefined,
    };
    const changed = Object.entries(fields)
      .filter(([, v]) => (Array.isArray(v) ? v.length > 0 : v !== undefined))
      .map(([k]) => k);
    if (changed.length === 0) {
      notifyAgent(inDb, '⚠️ update_group: nothing to change (provide name/description/admins/ban/link).');
      return;
    }
    const ok = await updateGroupSettings(platformId, fields);
    notifyAgent(
      inDb,
      ok
        ? `✅ Updated group ${platformId}: ${changed.join(', ')}.`
        : `⚠️ Could not update group ${platformId} (signal-cli rejected it).`,
    );
  };

  /**
   * LLM-path handler: the agent's `get_group_avatar` tool writes a
   * `{ action: 'get_group_avatar', platformId }` system message; here we fetch
   * the avatar, stage it into the agent's workspace, and report the path (or
   * that none is set) so the agent never confabulates having seen an image.
   */
  const handleGetGroupAvatar: DeliveryActionHandler = async (content, _session, inDb) => {
    const platformId = typeof content.platformId === 'string' ? content.platformId : '';
    if (!platformId.startsWith('group:')) {
      notifyAgent(inDb, '⚠️ get_group_avatar: the target must be a group destination.');
      return;
    }
    const bytes = await getGroupAvatarBytes(platformId);
    if (!bytes) {
      notifyAgent(inDb, `ℹ️ ${platformId} has no group avatar set (or it could not be fetched).`);
      return;
    }
    const staged = stageAvatarBytes(platformId, bytes);
    notifyAgent(
      inDb,
      staged
        ? `✅ Saved the group avatar for ${platformId} to ${staged} (${Math.round(bytes.length / 1024)} KB). Read it from there.`
        : `⚠️ Fetched the avatar for ${platformId} but could not stage it into your workspace.`,
    );
  };

  /**
   * LLM-path handler: the agent's `get_group_link` tool writes a
   * `{ action: 'get_group_link', platformId }` system message; here we read the
   * invite link and report it (or that it is disabled) so the agent never
   * confabulates a URL.
   */
  const handleGetGroupLink: DeliveryActionHandler = async (content, _session, inDb) => {
    const platformId = typeof content.platformId === 'string' ? content.platformId : '';
    if (!platformId.startsWith('group:')) {
      notifyAgent(inDb, '⚠️ get_group_link: the target must be a group destination.');
      return;
    }
    const link = await getGroupInviteLink(platformId);
    notifyAgent(
      inDb,
      link
        ? `🔗 Invite link for ${platformId}: ${link}`
        : `ℹ️ ${platformId} has no active invite link. Enable one with update_group({ link: "enabled" }).`,
    );
  };

  /**
   * LLM-path handler for `delete_group` — DESTRUCTIVE, so it does NOT execute
   * directly. It raises a standard approval card to an owner/admin; the actual
   * teardown runs only on approve, via the registered 'delete_group' approval
   * handler (see setup()). The tool's confirm:true is the agent-side guard;
   * this card is the human-side guard.
   */
  const handleDeleteGroup: DeliveryActionHandler = async (content, session, inDb) => {
    const platformId = typeof content.platformId === 'string' ? content.platformId : '';
    if (!platformId.startsWith('group:')) {
      notifyAgent(inDb, '⚠️ delete_group: the target must be a group destination.');
      return;
    }
    const mg = getMessagingGroupByPlatform('signal', platformId);
    const label = mg?.name ? `"${mg.name}"` : platformId;
    const agentName = getAgentGroup(session.agent_group_id)?.name ?? 'An agent';
    await requestApproval({
      session,
      agentName,
      action: 'delete_group',
      payload: { platformId },
      title: '⚠️ Delete group',
      question: `${agentName} wants to TEAR DOWN ${label}: remove all members, leave, and unwire it. This is irreversible. Approve?`,
    });
    notifyAgent(
      inDb,
      `🔐 Teardown of ${label} needs admin approval — a card has been sent. It won't proceed until approved.`,
    );
  };

  /**
   * LLM-path handler for `leave_group` — the bot quits the group (less
   * destructive than delete: others keep it) and unwires it from NanoClaw.
   * Not approval-gated; leaving is reversible (the bot can be re-added).
   */
  const handleLeaveGroup: DeliveryActionHandler = async (content, _session, inDb) => {
    const platformId = typeof content.platformId === 'string' ? content.platformId : '';
    if (!platformId.startsWith('group:')) {
      notifyAgent(inDb, '⚠️ leave_group: the target must be a group destination.');
      return;
    }
    const mg = getMessagingGroupByPlatform('signal', platformId);
    const label = mg?.name ? `"${mg.name}"` : platformId;
    const res = await leaveGroup(platformId);
    if (res.ok && mg) unwireMessagingGroup(mg.id);
    notifyAgent(
      inDb,
      res.ok
        ? `✅ Left ${label}: ${res.detail}. It is no longer wired to you.`
        : `⚠️ leave_group on ${label} failed: ${res.detail}`,
    );
  };

  /**
   * LLM-path handler: the agent's `create_group` MCP tool writes a
   * `{ action: 'create_group', name, members }` system message; here on the
   * host we create the Signal group via the primitive above, then auto-wire it
   * to the calling agent group (messaging_group + wiring; the wiring helper
   * also creates the addressing destination) and notify the agent of the
   * outcome via an inbound message — so it never confabulates success.
   */
  const handleCreateGroup: DeliveryActionHandler = async (content, session, inDb) => {
    const notify = (text: string): void => {
      try {
        insertMessage(inDb, {
          id: randomUUID(),
          kind: 'chat',
          timestamp: new Date().toISOString(),
          platformId: null,
          channelType: null,
          threadId: null,
          content: JSON.stringify({ text }),
          processAfter: null,
          recurrence: null,
        });
      } catch (err) {
        log.info('Signal: create_group notify failed', { err: String(err) });
      }
    };

    const name = typeof content.name === 'string' ? content.name.trim() : '';
    const members = (Array.isArray(content.members) ? content.members : []).filter(
      (m): m is string => typeof m === 'string' && m.length > 0,
    );
    // `mode` controls whether the new group is wired to the AI at all. ai
    // (default) → wire. irc/zero → bot-only: set the channel mode and DO NOT
    // wire, so NanoClaw never sees a message from it (no agent, no directory
    // entry, and the mode would mute it even if something tried).
    const mode = content.mode === 'irc' || content.mode === 'zero' ? content.mode : 'ai';
    if (!name) {
      notify('⚠️ create_group failed: a group name is required.');
      return;
    }

    const groupId = await createGroup(name, members);
    if (!groupId) {
      notify(`⚠️ Could not create Signal group "${name}" — signal-cli rejected it or returned no group id.`);
      return;
    }

    const platformId = `group:${groupId}`;
    const now = new Date().toISOString();
    let mg = getMessagingGroupByPlatform('signal', platformId);
    if (!mg) {
      createMessagingGroup({
        id: randomUUID(),
        channel_type: 'signal',
        platform_id: platformId,
        name,
        is_group: 1,
        unknown_sender_policy: 'request_approval',
        created_at: now,
      });
      mg = getMessagingGroupByPlatform('signal', platformId);
    }
    if (!mg) {
      notify(`⚠️ Created Signal group "${name}" (${platformId}) but failed to register it for wiring.`);
      return;
    }

    // Bot-only group: record the mode and leave it UNWIRED — no AI agent ever.
    if (mode !== 'ai') {
      const set = setChannelMode('signal', platformId, mode);
      log.info('Signal bot-only group created', { name, platformId, mode, modeSet: set });
      notify(
        `✅ Created bot-only Signal group "${name}" (${platformId}) in ${mode.toUpperCase()} mode with you as admin. ` +
          `It is NOT wired to NanoClaw — no AI agent will ever read it; the gateway host bot runs it. ` +
          (set ? '' : '⚠️ (mode flag could not be written — set it from the gateway to be safe.) '),
      );
      return;
    }

    // AI mode: wire to the calling agent group (idempotent). createMessagingGroupAgent
    // also creates the agent_destinations row used to address the group.
    const alreadyWired = getMessagingGroupAgents(mg.id).some((w) => w.agent_group_id === session.agent_group_id);
    if (!alreadyWired) {
      createMessagingGroupAgent({
        id: randomUUID(),
        messaging_group_id: mg.id,
        agent_group_id: session.agent_group_id,
        engage_mode: 'mention-sticky',
        engage_pattern: null,
        sender_scope: 'known',
        ignored_message_policy: 'accumulate',
        session_mode: 'shared',
        priority: 0,
        created_at: now,
      });
    }

    log.info('Signal group created + wired', { name, platformId, agentGroupId: session.agent_group_id });
    notify(
      `✅ Created Signal group "${name}" (${platformId}) with you as admin and wired it to you. ` +
        `It becomes addressable as a destination when your session next spawns (destinations materialize at spawn).`,
    );
  };

  // -- send helpers --

  async function sendReadReceipt(sender: string, timestamp?: number): Promise<void> {
    if (!connected || !tcp || !timestamp) return;
    try {
      const params: Record<string, unknown> = {
        recipient: [sender],
        targetTimestamp: [timestamp],
        type: 'read',
      };
      if (config.account) params.account = config.account;
      await tcp.rpc('sendReceipt', params);
      log.info('Signal read receipt sent', { sender, timestamp });
    } catch (err) {
      // info, not warn/debug — those levels don't reach logs/nanoclaw.log here.
      log.info('Signal: read receipt failed', { sender, timestamp, err: String(err) });
    }
  }

  async function sendReaction(platformId: string, targetMsgId: string, rawEmoji: string): Promise<void> {
    if (!connected || !tcp) return;
    const emoji = resolveEmoji(rawEmoji);
    // The host namespaces message ids as "<signal-timestamp>:<agent-group-id>"
    // by the time they reach the outbound queue — strip back to the timestamp
    // signal-cli targets by.
    const bareId = targetMsgId.split(':')[0];
    const targetTimestamp = Number(bareId);
    if (!emoji || !Number.isFinite(targetTimestamp) || targetTimestamp <= 0) {
      // info, not warn: warn-level lines don't reach logs/nanoclaw.log in
      // this deployment (cost a whole debugging session to discover).
      log.info('Signal: dropping malformed reaction', { platformId, targetMsgId, rawEmoji });
      return;
    }

    // signal-cli targets reactions by (author, timestamp). In a DM the peer
    // authored everything we react to; in groups, use the author remembered
    // at inbound time (bounded cache — very old messages can miss).
    const isGroup = platformId.startsWith('group:');
    const targetAuthor = isGroup ? reactionTargets.get(bareId) : platformId;
    if (!targetAuthor) {
      log.info('Signal: no author known for reaction target', {
        platformId,
        targetMsgId,
        ...authorCacheMissInfo(),
      });
      return;
    }

    const params: Record<string, unknown> = { emoji, targetAuthor, targetTimestamp };
    if (config.account) params.account = config.account;
    if (isGroup) {
      params.groupId = platformId.slice('group:'.length);
    } else {
      params.recipient = [platformId];
    }

    try {
      await tcp.rpc('sendReaction', params);
      log.info('Signal reaction sent', { platformId, emoji, targetTimestamp });
    } catch (err) {
      log.error('Signal: sendReaction failed', { platformId, emoji, err });
    }
  }

  // Pin / unpin a message. signal-cli targets it by (author, timestamp) — the
  // same pair reactions use — so we resolve the author from the inbound cache
  // (reactionTargets), which is populated for every message seen and every
  // message we sent. pinDuration is seconds; -1 = forever (pin only).
  async function sendPin(platformId: string, targetMsgId: string, duration: number, unpin: boolean): Promise<void> {
    if (!connected || !tcp) return;
    const bareId = targetMsgId.split(':')[0];
    const targetTimestamp = Number(bareId);
    if (!Number.isFinite(targetTimestamp) || targetTimestamp <= 0) {
      log.info('Signal: dropping malformed pin', { platformId, targetMsgId, unpin });
      return;
    }
    const isGroup = platformId.startsWith('group:');
    const targetAuthor = isGroup ? reactionTargets.get(bareId) : platformId;
    if (!targetAuthor) {
      log.info('Signal: no author known for pin target', { platformId, targetMsgId, ...authorCacheMissInfo() });
      return;
    }
    const params: Record<string, unknown> = { targetAuthor, targetTimestamp };
    if (config.account) params.account = config.account;
    if (isGroup) params.groupId = platformId.slice('group:'.length);
    else params.recipient = [platformId];
    if (!unpin) params.pinDuration = duration; // -1 forever
    try {
      await tcp.rpc(unpin ? 'sendUnpinMessage' : 'sendPinMessage', params);
      log.info(`Signal ${unpin ? 'unpin' : 'pin'} sent`, { platformId, targetTimestamp });
    } catch (err) {
      log.error(`Signal: ${unpin ? 'unpin' : 'pin'} failed`, { platformId, targetTimestamp, err });
    }
  }

  // Edit a previously-sent message in place. signal-cli does this via the
  // `send` method with an `editTimestamp` naming the original message's
  // timestamp (its Signal message id). Only the bot's own messages sent after
  // send-id tracking landed are editable; ids arrive host-namespaced
  // "<ts>:<agent-group-id>" and are stripped to the bare timestamp.
  async function sendEdit(platformId: string, targetMsgId: string, text: string): Promise<void> {
    if (!connected || !tcp) return;
    const bareId = targetMsgId.split(':')[0];
    const editTimestamp = Number(bareId);
    if (!text || !Number.isFinite(editTimestamp) || editTimestamp <= 0) {
      log.info('Signal: dropping malformed edit', { platformId, targetMsgId });
      return;
    }
    const { text: plainText, textStyles } = parseSignalStyles(text);
    const params: Record<string, unknown> = { message: plainText, editTimestamp };
    if (config.account) params.account = config.account;
    if (textStyles.length > 0) {
      params.textStyle = textStyles.map((s) => `${s.start}:${s.length}:${s.style}`);
    }
    if (platformId.startsWith('group:')) {
      params.groupId = platformId.slice('group:'.length);
    } else {
      params.recipient = [platformId];
    }
    try {
      await tcp.rpc('send', params);
      log.info('Signal message edited', { platformId, editTimestamp });
    } catch (err) {
      log.info('Signal: sendEdit failed', { platformId, editTimestamp, err: String(err) });
    }
  }

  /**
   * Delete a previously-sent message for everyone (signal-cli `remoteDelete`,
   * targeting the original message's timestamp). Only our own messages have a
   * stored send-id; ids arrive host-namespaced "<ts>:<agent-group-id>".
   */
  async function sendRemoteDelete(platformId: string, targetMsgId: string): Promise<void> {
    if (!connected || !tcp) return;
    const targetTimestamp = Number(targetMsgId.split(':')[0]);
    if (!Number.isFinite(targetTimestamp) || targetTimestamp <= 0) {
      log.info('Signal: dropping malformed delete', { platformId, targetMsgId });
      return;
    }
    const params: Record<string, unknown> = { targetTimestamp };
    if (config.account) params.account = config.account;
    if (platformId.startsWith('group:')) {
      params.groupId = platformId.slice('group:'.length);
    } else {
      params.recipient = [platformId];
    }
    try {
      await tcp.rpc('remoteDelete', params);
      log.info('Signal message deleted', { platformId, targetTimestamp });
    } catch (err) {
      log.info('Signal: remoteDelete failed', { platformId, targetTimestamp, err: String(err) });
    }
  }

  /**
   * Create a Signal poll via signal-cli `sendPollCreate`. `multipleAnswers`
   * controls single- vs multi-select. Returns the poll's timestamp (its id).
   */
  async function sendPoll(
    platformId: string,
    question: string,
    options: string[],
    multipleAnswers: boolean,
  ): Promise<string | undefined> {
    if (!connected || !tcp) return undefined;
    const params: Record<string, unknown> = { question, options, multipleAnswers };
    if (config.account) params.account = config.account;
    if (platformId.startsWith('group:')) {
      params.groupId = platformId.slice('group:'.length);
    } else {
      params.recipient = [platformId];
    }
    try {
      const res = (await tcp.rpc('sendPollCreate', params)) as { timestamp?: number } | undefined;
      log.info('Signal poll created', { platformId, options: options.length, multipleAnswers });
      if (res?.timestamp) {
        // Register so inbound votes (which carry only option indices) can be
        // mapped to option text + tallied in signal-polls.json.
        registerPoll(String(res.timestamp), platformId, question, options);
        return String(res.timestamp);
      }
      return undefined;
    } catch (err) {
      log.error('Signal: sendPoll failed', { platformId, err: String(err) });
      return undefined;
    }
  }

  async function sendText(
    platformId: string,
    text: string,
    quote?: { timestamp: number; author: string },
  ): Promise<string | undefined> {
    if (!connected || !tcp) return undefined;

    echoCache.remember(platformId, text);

    const MAX_CHUNK = 4000;
    const chunks = text.length <= MAX_CHUNK ? [text] : chunkText(text, MAX_CHUNK);

    // signal-cli's send response carries the message timestamp — Signal's
    // message id. Returned to the host (persisted as platform_msg_id) so
    // agents can quote-reply/react to the bot's OWN messages by #N id.
    let sentTimestamp: number | undefined;

    for (const [chunkIndex, chunk] of chunks.entries()) {
      try {
        const { text: plainText, textStyles } = parseSignalStyles(chunk);
        const params: Record<string, unknown> = { message: plainText };
        if (config.account) params.account = config.account;
        // Quote applies to the first chunk only — follow-up chunks of a long
        // reply shouldn't each re-quote the original.
        if (quote && chunkIndex === 0) {
          params.quoteTimestamp = quote.timestamp;
          params.quoteAuthor = quote.author;
        }
        if (textStyles.length > 0) {
          params.textStyle = textStyles.map((s) => `${s.start}:${s.length}:${s.style}`);
        }

        if (platformId.startsWith('group:')) {
          params.groupId = platformId.slice('group:'.length);
        } else {
          params.recipient = [platformId];
        }

        let res: { timestamp?: number } | undefined;
        try {
          res = (await tcp.rpc('send', params)) as { timestamp?: number } | undefined;
        } catch (styledErr) {
          if (textStyles.length > 0) {
            log.debug('Signal: textStyle rejected, retrying with markup');
            delete params.textStyle;
            params.message = chunk;
            res = (await tcp.rpc('send', params)) as { timestamp?: number } | undefined;
          } else {
            throw styledErr;
          }
        }
        if (chunkIndex === 0 && res?.timestamp) sentTimestamp = res.timestamp;
      } catch (err) {
        log.error('Signal: send failed', { platformId, err });
      }
    }

    // Remember ourselves as the author so group quotes/reactions targeting
    // our own messages can resolve their author later.
    if (sentTimestamp !== undefined) {
      rememberReactionTarget(String(sentTimestamp), config.account);
    }

    log.info('Signal message sent', { platformId, length: text.length, timestamp: sentTimestamp });
    return sentTimestamp !== undefined ? String(sentTimestamp) : undefined;
  }

  /**
   * Send one or more file attachments via signal-cli's `send` JSON-RPC, which
   * accepts an `attachments` array of host filesystem paths. The OutboundFile
   * Buffer is materialized to an OS temp file so signal-cli can read it, then
   * removed in the finally block.
   *
   * Caption text, if any, is sent first via `sendText` (which handles chunking
   * + textStyles) — keeps this function single-purpose and avoids a long
   * caption colliding with signal-cli's per-message size limits.
   */
  async function sendAttachments(
    platformId: string,
    files: { filename: string; data: Buffer }[],
    voiceNote = false,
  ): Promise<void> {
    if (!connected || !tcp) return;
    if (files.length === 0) return;

    const tempPaths: string[] = [];
    for (const file of files) {
      const safeName = file.filename.replace(/[/\\\0]/g, '_');
      const tempPath = join(tmpdir(), `signal-out-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${safeName}`);
      writeFileSync(tempPath, file.data);
      tempPaths.push(tempPath);
    }

    // The `send` RPC reads attachment paths from the DAEMON's filesystem. When
    // the daemon runs in a container it cannot see the host temp files, so copy
    // each into the container and hand the daemon the in-container path (mirror
    // of the inbound docker-cp staging). Without this, attachments silently
    // never arrive on a containerized daemon.
    const container = config.attachmentContainer;
    let rpcPaths = tempPaths;
    let containerPaths: string[] = [];
    if (container) {
      containerPaths = tempPaths.map((p) => `/tmp/${basename(p)}`);
      for (let i = 0; i < tempPaths.length; i++) {
        try {
          execFileSync('docker', ['cp', tempPaths[i], `${container}:${containerPaths[i]}`], { stdio: 'ignore' });
        } catch (err) {
          log.error('Signal: docker cp of outbound attachment failed', {
            file: tempPaths[i],
            err: String(err),
          });
        }
      }
      rpcPaths = containerPaths;
    }

    try {
      const params: Record<string, unknown> = { attachments: rpcPaths };
      // signal-cli's `--voice-note` flag → JSON-RPC `voiceNote: true`, which
      // makes Signal render the (single) audio attachment as a playable voice
      // message instead of a file card.
      if (voiceNote) params.voiceNote = true;
      if (config.account) params.account = config.account;
      if (platformId.startsWith('group:')) {
        params.groupId = platformId.slice('group:'.length);
      } else {
        params.recipient = [platformId];
      }
      await tcp.rpc('send', params);
      log.info('Signal attachments sent', { platformId, count: files.length, filenames: files.map((f) => f.filename) });
    } catch (err) {
      log.error('Signal: attachment send failed', { platformId, count: files.length, err });
    } finally {
      for (const p of tempPaths) {
        try {
          unlinkSync(p);
        } catch {
          /* best-effort cleanup */
        }
      }
      // Defer the daemon-side rm: signal-cli uploads attachments asynchronously
      // after `send` returns, so an immediate rm races the upload and large
      // files (GIFs) fail with AttachmentInvalidException. See deferDaemonTmpCleanup.
      // (-u 0 inside: docker cp writes as root and /tmp is sticky.)
      deferDaemonTmpCleanup(container, containerPaths);
    }
  }

  async function waitForDaemon(): Promise<boolean> {
    const maxWait = 30_000;
    const pollInterval = 1000;
    const start = Date.now();

    while (Date.now() - start < maxWait) {
      if (daemon?.isExited()) return false;
      const ok = await signalTcpCheck(config.tcpHost, config.tcpPort);
      if (ok) return true;
      await sleep(pollInterval);
    }
    return false;
  }

  // -- adapter --

  const adapter: ChannelAdapter = {
    name: 'signal',
    channelType: 'signal',
    supportsThreads: false,

    // Consumer-agnostic group primitives — see createGroup()/updateGroupMembers()
    // above. Exposed here so a non-LLM host-side consumer can call them directly
    // via the channel registry, independent of the agent/LLM message loop.
    createGroup,
    updateGroupMembers,
    updateGroupSettings,

    async setup(cfg: ChannelSetup): Promise<void> {
      setup = cfg;

      if (config.manageDaemon) {
        daemon = spawnSignalDaemon(config.cliPath, config.account, config.tcpHost, config.tcpPort);
        const ready = await waitForDaemon();
        if (!ready) {
          daemon.stop();
          throw new Error('Signal daemon failed to start. Is signal-cli installed and your account linked?');
        }
      } else {
        const ok = await signalTcpCheck(config.tcpHost, config.tcpPort);
        if (!ok) {
          const err = new Error(
            `Signal daemon not reachable at ${config.tcpHost}:${config.tcpPort}. Start it manually or set SIGNAL_MANAGE_DAEMON=true`,
          );
          (err as any).name = 'NetworkError';
          throw err;
        }
      }

      tcp = new SignalTcpClient(config.tcpHost, config.tcpPort);
      await tcp.connect({
        onNotification: handleNotification,
        // Signal the adapter that the daemon dropped us. No auto-reconnect yet
        // — subsequent deliver/setTyping calls short-circuit on `connected`
        // and log rather than throw into the retry loop. Operators see this in
        // logs/nanoclaw.log and can restart the service.
        onClose: () => {
          if (!connected) return;
          connected = false;
          log.warn('Signal channel lost TCP connection to signal-cli daemon', {
            account: config.account,
            host: config.tcpHost,
            port: config.tcpPort,
          });
        },
      });

      try {
        await tcp.rpc('updateProfile', {
          name: 'NanoClaw',
          account: config.account,
        });
      } catch {
        log.debug('Signal: could not set profile name');
      }

      try {
        await tcp.rpc('updateConfiguration', {
          typingIndicators: true,
          account: config.account,
        });
      } catch {
        log.debug('Signal: could not enable typing indicators');
      }

      connected = true;
      log.info('Signal channel connected', {
        account: config.account,
        host: config.tcpHost,
        port: config.tcpPort,
      });

      // Resolve own identifiers. getUserStatus by number returns the PNI;
      // the ACI (which mentions carry) is harvested from our own group
      // membership entries in writeSignalDirectory below.
      try {
        const status = (await tcp.rpc('getUserStatus', {
          recipient: [config.account],
          account: config.account,
        })) as Array<{ uuid?: string }> | undefined;
        const pni = status?.[0]?.uuid;
        if (pni) ownIds.add(pni);
        log.info('Signal own ids (pre-directory)', { ownIds: [...ownIds].join(',') });
      } catch (err) {
        log.info('Signal: getUserStatus failed (mention detection uses number + ACI only)', {
          err: String(err),
        });
      }

      // Workspace directory file (groups, members, resolved names) for wired
      // agents — written now and refreshed periodically.
      void writeSignalDirectory();
      directoryTimer = setInterval(() => void writeSignalDirectory(), 10 * 60 * 1000);

      // Register the LLM-path group-create action once. Registered here (not at
      // module load) so the handler closes over the live `tcp`/`config`.
      if (!createGroupActionRegistered) {
        registerDeliveryAction('create_group', handleCreateGroup);
        registerDeliveryAction('update_group_members', handleUpdateGroupMembers);
        registerDeliveryAction('update_group', handleUpdateGroup);
        registerDeliveryAction('get_group_avatar', handleGetGroupAvatar);
        registerDeliveryAction('get_group_link', handleGetGroupLink);
        registerDeliveryAction('delete_group', handleDeleteGroup);
        registerDeliveryAction('leave_group', handleLeaveGroup);
        // Destructive teardown runs only after a human approves the card raised
        // by handleDeleteGroup. The teardown + unwire happen here, on approve.
        registerApprovalHandler('delete_group', async ({ payload, notify }) => {
          const platformId = typeof payload.platformId === 'string' ? payload.platformId : '';
          if (!platformId.startsWith('group:')) {
            notify('⚠️ delete_group: invalid target.');
            return;
          }
          const mg = getMessagingGroupByPlatform('signal', platformId);
          const label = mg?.name ? `"${mg.name}"` : platformId;
          const res = await deleteGroupTeardown(platformId);
          if (res.ok && mg) unwireMessagingGroup(mg.id);
          notify(
            res.ok
              ? `✅ Tore down ${label}: ${res.detail}. It is no longer wired to you.`
              : `⚠️ delete_group on ${label} did not fully complete: ${res.detail}`,
          );
        });
        createGroupActionRegistered = true;
      }
    },

    async teardown(): Promise<void> {
      connected = false;
      if (directoryTimer) {
        clearInterval(directoryTimer);
        directoryTimer = null;
      }
      tcp?.close();
      tcp = null;
      if (daemon && config.manageDaemon) {
        daemon.stop();
        await daemon.exited;
      }
      daemon = null;
      log.info('Signal channel disconnected');
    },

    isConnected(): boolean {
      return connected;
    },

    async deliver(platformId: string, _threadId: string | null, message: OutboundMessage): Promise<string | undefined> {
      const content = message.content as Record<string, unknown> | string | undefined;

      // Reaction operation from the agent's add_reaction tool — an emoji on
      // an existing message, not a text send. content:
      //   { operation: 'reaction', messageId: <inbound msg id>, emoji: <shortcode> }
      if (content && typeof content === 'object' && content.operation === 'reaction') {
        await sendReaction(platformId, String(content.messageId ?? ''), String(content.emoji ?? ''));
        return undefined;
      }

      // Edit operation from the agent's edit_message tool — replace the text
      // of a previously-sent message. content:
      //   { operation: 'edit', messageId: <our sent msg id>, text: <new text> }
      // signal-cli has no separate edit RPC: it's `send` with an editTimestamp.
      if (content && typeof content === 'object' && content.operation === 'edit') {
        await sendEdit(platformId, String(content.messageId ?? ''), String(content.text ?? ''));
        return undefined;
      }

      // Delete operation from the agent's delete_message tool — remote-delete a
      // previously-sent message. content: { operation: 'delete', messageId }.
      if (content && typeof content === 'object' && content.operation === 'delete') {
        await sendRemoteDelete(platformId, String(content.messageId ?? ''));
        return undefined;
      }

      // Pin / unpin operations from the agent's pin_message / unpin_message
      // tools. content: { operation: 'pin'|'unpin', messageId, duration? }.
      if (content && typeof content === 'object' && (content.operation === 'pin' || content.operation === 'unpin')) {
        const durRaw = Number((content as Record<string, unknown>).duration);
        const duration = Number.isFinite(durRaw) && durRaw > 0 ? durRaw : -1;
        await sendPin(platformId, String(content.messageId ?? ''), duration, content.operation === 'unpin');
        return undefined;
      }

      // Poll operation from the agent's create_poll tool. content:
      //   { operation: 'poll', question, options: [...], multiple?: bool }
      if (content && typeof content === 'object' && content.operation === 'poll') {
        const c = content as Record<string, unknown>;
        const question = String(c.question ?? '').trim();
        const options = Array.isArray(c.options)
          ? c.options.map((o) => String(o)).filter((o) => o.trim().length > 0)
          : [];
        const multiple = c.multiple !== false;
        if (!question || options.length < 2) {
          log.info('Signal: poll dropped — needs a question and >=2 options', { platformId });
          return undefined;
        }
        return await sendPoll(platformId, question, options, multiple);
      }

      // Set-group-avatar operation from the agent's set_group_avatar tool. The
      // image bytes arrive resolved in message.files (delivered via the outbox).
      //   { operation: 'setAvatar', files: ['<image>'] }
      if (content && typeof content === 'object' && content.operation === 'setAvatar') {
        await sendGroupAvatar(platformId, message.files ?? []);
        return undefined;
      }

      // Sing operation from the agent's send_song tool — synthesize sung audio
      // via the Bark sidecar (slow, host-side) and deliver as a voice note.
      //   { operation: 'song', text, voice? }
      if (content && typeof content === 'object' && content.operation === 'song') {
        const c = content as Record<string, unknown>;
        const text = String(c.text ?? '').trim();
        const voice = typeof c.voice === 'string' ? c.voice : undefined;
        if (!text) {
          log.info('Signal: song dropped — empty text', { platformId });
          return undefined;
        }
        const ogg = await synthesizeSong(text, voice);
        if (!ogg) {
          log.info('Signal: song synthesis unavailable/failed', { platformId });
          return undefined;
        }
        await sendAttachments(platformId, [{ filename: 'song.ogg', data: ogg }], true);
        return undefined;
      }

      // Guard: any other explicit operation the adapter doesn't implement.
      // Without this, an unhandled op that happens to carry a `text` field
      // falls through to the plain-send path below and is delivered as a NEW
      // message — which is exactly how unimplemented ops mis-sent while the
      // agent reported false success. Drop loudly instead of mis-sending.
      if (content && typeof content === 'object' && typeof content.operation === 'string') {
        log.info('Signal: unsupported delivery operation dropped', {
          operation: content.operation,
          platformId,
        });
        return undefined;
      }

      let text: string | null = null;
      if (typeof content === 'string') {
        text = content;
      } else if (content && typeof content === 'object' && typeof content.text === 'string') {
        text = content.text;
      }

      const files = message.files ?? [];

      // Interactive question/approval cards: {questionId, title?, options[]}.
      // No buttons on Signal — render as numbered text and remember the open
      // question so the next matching reply becomes the answer. Without this
      // branch cards fell into the no-text path and vanished silently (the
      // exact failure mode that ate the channel-registration card).
      if (
        content &&
        typeof content === 'object' &&
        typeof (content as Record<string, unknown>).questionId === 'string' &&
        Array.isArray((content as Record<string, unknown>).options)
      ) {
        const card = content as unknown as {
          questionId: string;
          title?: string;
          question?: string;
          text?: string;
          options: Array<{ label?: string; value?: string; selectedLabel?: string } | string>;
        };
        const options = card.options.map((o, i) =>
          typeof o === 'string'
            ? { label: o, value: o }
            : {
                label: o.label ?? o.value ?? `option ${i + 1}`,
                value: o.value ?? o.label ?? String(i + 1),
                selectedLabel: o.selectedLabel,
              },
        );
        // Title AND body — the body usually carries the who/where ("X wants
        // to talk to your agent in Y"); rendering only the title produced
        // anonymous, useless cards.
        const open: OpenCard = {
          questionId: card.questionId,
          title: [card.title, card.question ?? card.text].filter((s) => s && s.trim()).join('\n') || 'Please choose:',
          options,
        };
        const queue = pendingQuestionsByChat.get(platformId) ?? [];
        queue.push(open);
        pendingQuestionsByChat.set(platformId, queue);
        // Render every card on arrival so nothing is invisible, but replies
        // resolve the queue head — the render says when it's not yet "live".
        const position = queue.length - 1;
        await sendText(
          platformId,
          position === 0
            ? renderCardText(open, 0)
            : `${renderCardText(open, 0)}\n(queued behind ${position} earlier request${position > 1 ? 's' : ''} — answer those first)`,
        );
        log.info('Signal question card rendered', {
          platformId,
          questionId: card.questionId,
          options: options.length,
          queuePosition: position,
        });
        return undefined;
      }

      // Quote-reply: content.replyTo.messageId references an inbound message
      // (host-namespaced id). Resolve to the (timestamp, author) pair that
      // signal-cli's quote fields need — author from the same bounded cache
      // reactions use (DMs: always the peer). Unresolvable target → send
      // unquoted rather than not at all, and say so in the log.
      let quote: { timestamp: number; author: string } | undefined;
      const replyToRaw =
        content && typeof content === 'object' ? (content as { replyTo?: { messageId?: unknown } }).replyTo : undefined;
      if (replyToRaw?.messageId !== undefined) {
        const bare = String(replyToRaw.messageId).split(':')[0];
        const ts = Number(bare);
        const author = platformId.startsWith('group:') ? reactionTargets.get(bare) : platformId;
        if (Number.isFinite(ts) && ts > 0 && author) {
          quote = { timestamp: ts, author };
        } else {
          log.info('Signal: replyTo target unresolvable, sending unquoted', {
            platformId,
            replyTo: String(replyToRaw.messageId),
            ...authorCacheMissInfo(),
          });
        }
      }

      // Voice notes: content.voiceNote marks the (single) audio attachment as a
      // Signal voice message rather than a generic file. Set by the send_voice
      // tool (TTS output).
      const voiceNote =
        typeof content === 'object' && content !== null && (content as Record<string, unknown>).voiceNote === true;

      // Send accompanying text first so it lands above the attachment(s) in
      // the recipient's chat. Both branches no-op cleanly if their input is
      // empty, so any combination of (text, files) works.
      let sentId: string | undefined;
      if (text) sentId = await sendText(platformId, text, quote);
      if (files.length > 0) await sendAttachments(platformId, files, voiceNote);
      return sentId;
    },

    async setTyping(platformId: string, _threadId: string | null): Promise<void> {
      if (!connected || !tcp) return;

      try {
        // Uniform across chat types (consistency rule): signal-cli's
        // sendTyping takes groupId for groups, recipient for DMs.
        const params: Record<string, unknown> = {};
        if (platformId.startsWith('group:')) {
          params.groupId = platformId.slice('group:'.length);
        } else {
          params.recipient = [platformId];
        }
        if (config.account) params.account = config.account;
        await tcp.rpc('sendTyping', params);
      } catch (err) {
        log.info('Signal: typing indicator failed', { platformId, err: String(err) });
      }
    },
  };

  return adapter;
}

// ---------------------------------------------------------------------------
// Self-registration
// ---------------------------------------------------------------------------

const DEFAULT_TCP_HOST = '127.0.0.1';
const DEFAULT_TCP_PORT = 7583;

registerChannelAdapter('signal', {
  factory: () => {
    const envVars = readEnvFile([
      'SIGNAL_ACCOUNT',
      'SIGNAL_TCP_HOST',
      'SIGNAL_TCP_PORT',
      'SIGNAL_CLI_PATH',
      'SIGNAL_MANAGE_DAEMON',
      'SIGNAL_DATA_DIR',
      'SIGNAL_ATTACHMENT_CONTAINER',
      'SIGNAL_ATTACHMENT_CONTAINER_DIR',
      'WHISPER_URL',
      'BARK_URL',
    ]);

    const account = process.env.SIGNAL_ACCOUNT || envVars.SIGNAL_ACCOUNT || '';
    if (!account) {
      log.debug('Signal: SIGNAL_ACCOUNT not set, skipping channel');
      return null;
    }

    const cliPath = process.env.SIGNAL_CLI_PATH || envVars.SIGNAL_CLI_PATH || 'signal-cli';
    const tcpHost = process.env.SIGNAL_TCP_HOST || envVars.SIGNAL_TCP_HOST || DEFAULT_TCP_HOST;
    const tcpPort = parseInt(process.env.SIGNAL_TCP_PORT || envVars.SIGNAL_TCP_PORT || String(DEFAULT_TCP_PORT), 10);
    const manageDaemon = (process.env.SIGNAL_MANAGE_DAEMON || envVars.SIGNAL_MANAGE_DAEMON || 'true') === 'true';

    const signalDataDir =
      process.env.SIGNAL_DATA_DIR || envVars.SIGNAL_DATA_DIR || join(homedir(), '.local', 'share', 'signal-cli');

    // Only check for `signal-cli` on PATH when the operator left cliPath at
    // the default AND asked us to manage the daemon. A custom absolute path
    // is treated as an explicit promise and spawn will surface its own ENOENT.
    if (manageDaemon && cliPath === 'signal-cli') {
      try {
        execFileSync('which', ['signal-cli'], { stdio: 'ignore' });
      } catch {
        log.debug('Signal: signal-cli binary not found, skipping channel');
        return null;
      }
    }

    const attachmentContainer =
      process.env.SIGNAL_ATTACHMENT_CONTAINER || envVars.SIGNAL_ATTACHMENT_CONTAINER || undefined;
    const attachmentContainerDir =
      process.env.SIGNAL_ATTACHMENT_CONTAINER_DIR || envVars.SIGNAL_ATTACHMENT_CONTAINER_DIR || undefined;
    const whisperUrl = process.env.WHISPER_URL || envVars.WHISPER_URL || undefined;
    const barkUrl = process.env.BARK_URL || envVars.BARK_URL || undefined;

    return createSignalAdapter({
      cliPath,
      account,
      tcpHost,
      tcpPort,
      manageDaemon,
      signalDataDir,
      attachmentContainer,
      attachmentContainerDir,
      whisperUrl,
      barkUrl,
    });
  },
});
