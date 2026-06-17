/**
 * Core MCP tools: send_message, send_file, edit_message, add_reaction.
 *
 * All outbound tools resolve destinations via the local destination map
 * (see destinations.ts). Agents reference destinations by name; the map
 * translates name → routing tuple. Permission enforcement happens on
 * the host side in delivery.ts via the agent_destinations table.
 */
import { execFileSync } from 'node:child_process';
import os from 'node:os';

import fs from 'fs';
import path from 'path';

import { getCurrentInReplyTo } from '../current-batch.js';
import { findByName, getAllDestinations } from '../destinations.js';
import { getMessageIdBySeq, getRoutingBySeq, writeMessageOut } from '../db/messages-out.js';
import { getSessionRouting } from '../db/session-routing.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

function destinationList(): string {
  const all = getAllDestinations();
  if (all.length === 0) return '(none)';
  return all.map((d) => d.name).join(', ');
}

/**
 * Resolve a destination name to routing fields.
 *
 * If `to` is omitted, use the session's default reply routing (channel +
 * thread the conversation is in) — the agent replies in place.
 *
 * If `to` is specified, look up the named destination. If it resolves to
 * the same channel the session is bound to, the session's thread_id is
 * preserved so replies land in the correct thread. Otherwise thread_id
 * is null (a cross-destination send starts a new conversation).
 */
function resolveRouting(
  to: string | undefined,
): { channel_type: string; platform_id: string; thread_id: string | null; resolvedName: string } | { error: string } {
  if (!to) {
    // Default: reply to whatever thread/channel this session is bound to.
    const session = getSessionRouting();
    if (session.channel_type && session.platform_id) {
      return {
        channel_type: session.channel_type,
        platform_id: session.platform_id,
        thread_id: session.thread_id,
        resolvedName: '(current conversation)',
      };
    }
    // No session routing (e.g., agent-shared or internal-only agent) —
    // fall back to the legacy single-destination shortcut.
    const all = getAllDestinations();
    if (all.length === 0) return { error: 'No destinations configured.' };
    if (all.length > 1) {
      return {
        error: `You have multiple destinations — specify "to". Options: ${all.map((d) => d.name).join(', ')}`,
      };
    }
    to = all[0].name;
  }
  const dest = findByName(to);
  if (!dest) return { error: `Unknown destination "${to}". Known: ${destinationList()}` };
  if (dest.type === 'channel') {
    // If the destination is the same channel the session is bound to,
    // preserve the thread_id so replies land in the correct thread.
    const session = getSessionRouting();
    const threadId =
      session.channel_type === dest.channelType && session.platform_id === dest.platformId ? session.thread_id : null;
    return {
      channel_type: dest.channelType!,
      platform_id: dest.platformId!,
      thread_id: threadId,
      resolvedName: to,
    };
  }
  return { channel_type: 'agent', platform_id: dest.agentGroupId!, thread_id: null, resolvedName: to };
}

export const sendMessage: McpToolDefinition = {
  tool: {
    name: 'send_message',
    description:
      'Send a message to a named destination. If you have only one destination, you can omit `to`. Pass `replyTo` to quote-reply to a specific message (quoting is only possible via this tool). This call IS a full delivery — do not also emit a `<message>` block with the same content, or it will be sent twice.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: {
          type: 'string',
          description: 'Destination name (e.g., "family", "worker-1"). Optional if you have only one destination.',
        },
        text: { type: 'string', description: 'Message content' },
        replyTo: {
          type: 'integer',
          description: 'Optional message ID (the numeric #N id shown in messages) to quote-reply to',
        },
      },
      required: ['text'],
    },
  },
  async handler(args) {
    const text = args.text as string;
    if (!text) return err('text is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    // Quote-reply: accept BOTH id forms the agent encounters — small numbers
    // are NanoClaw seq ids (resolved via the delivered table), 13-digit
    // values are platform message ids (Signal timestamps) exactly as shown
    // in reaction notifications. Adapters that support quoting (signal)
    // render it; others ignore the field.
    let replyTo: { messageId: string } | undefined;
    if (args.replyTo !== undefined) {
      const raw = Number(args.replyTo);
      if (raw >= 1e12) {
        replyTo = { messageId: String(raw) };
      } else {
        const rPlatformId = raw ? getMessageIdBySeq(raw) : null;
        if (!rPlatformId) return err(`replyTo message #${args.replyTo} not found`);
        replyTo = { messageId: rPlatformId };
      }
    }

    const id = generateId();
    const seq = writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ text, ...(replyTo ? { replyTo } : {}) }),
    });

    log(`send_message: #${seq} → ${routing.resolvedName}`);
    return ok(`Message sent to ${routing.resolvedName} (id: ${seq})`);
  },
};

export const sendFile: McpToolDefinition = {
  tool: {
    name: 'send_file',
    description: 'Send a file to a named destination. If you have only one destination, you can omit `to`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name. Optional if you have only one destination.' },
        path: { type: 'string', description: 'File path (relative to /workspace/agent/ or absolute)' },
        text: { type: 'string', description: 'Optional accompanying message' },
        filename: { type: 'string', description: 'Display name (default: basename of path)' },
      },
      required: ['path'],
    },
  },
  async handler(args) {
    const filePath = args.path as string;
    if (!filePath) return err('path is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve('/workspace/agent', filePath);
    if (!fs.existsSync(resolvedPath)) return err(`File not found: ${filePath}`);

    const id = generateId();
    const filename = (args.filename as string) || path.basename(resolvedPath);

    const outboxDir = path.join('/workspace/outbox', id);
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.copyFileSync(resolvedPath, path.join(outboxDir, filename));

    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ text: (args.text as string) || '', files: [filename] }),
    });

    log(`send_file: ${id} → ${routing.resolvedName} (${filename})`);
    return ok(`File sent to ${routing.resolvedName} (id: ${id}, filename: ${filename})`);
  },
};

export const editMessage: McpToolDefinition = {
  tool: {
    name: 'edit_message',
    description: 'Edit a previously sent message. Targets the same destination the original message was sent to.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages)' },
        text: { type: 'string', description: 'New message content' },
      },
      required: ['messageId', 'text'],
    },
  },
  async handler(args) {
    const seq = Number(args.messageId);
    const text = args.text as string;
    if (!seq || !text) return err('messageId and text are required');

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    const id = generateId();
    writeMessageOut({
      id,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'edit', messageId: platformId, text }),
    });

    log(`edit_message: #${seq} → ${platformId}`);
    return ok(`Message edit queued for #${seq}`);
  },
};

export const deleteMessage: McpToolDefinition = {
  tool: {
    name: 'delete_message',
    description:
      'Delete a message you previously sent — a remote delete that removes it for everyone in the chat. ' +
      'Pass `messageId` as the integer id shown for your message. Only your own messages can be deleted.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages) of YOUR message' },
      },
      required: ['messageId'],
    },
  },
  async handler(args) {
    const seq = Number(args.messageId);
    if (!seq) return err('messageId is required');

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    writeMessageOut({
      id: generateId(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'delete', messageId: platformId }),
    });

    log(`delete_message: #${seq} → ${platformId}`);
    return ok(`Delete queued for #${seq}`);
  },
};

export const addReaction: McpToolDefinition = {
  tool: {
    name: 'add_reaction',
    description: 'Add an emoji reaction to a message.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages)' },
        emoji: { type: 'string', description: 'Emoji name (e.g., thumbs_up, heart, check)' },
      },
      required: ['messageId', 'emoji'],
    },
  },
  async handler(args) {
    const seq = Number(args.messageId);
    const emoji = args.emoji as string;
    if (!seq || !emoji) return err('messageId and emoji are required');

    // Same dual-id handling as send_message's replyTo: 13-digit values are
    // platform (Signal timestamp) ids straight from reaction notifications.
    if (seq >= 1e12) {
      const routing = getSessionRouting();
      if (!routing || !routing.channel_type || !routing.platform_id) {
        return err('Cannot determine destination for platform-id reaction');
      }
      const id = generateId();
      writeMessageOut({
        id,
        kind: 'chat',
        platform_id: routing.platform_id,
        channel_type: routing.channel_type,
        thread_id: routing.thread_id,
        content: JSON.stringify({ operation: 'reaction', messageId: String(seq), emoji }),
      });
      log(`add_reaction: platform-id ${seq} → ${emoji}`);
      return ok(`Reaction queued for message ${seq}`);
    }

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    const id = generateId();
    writeMessageOut({
      id,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'reaction', messageId: platformId, emoji }),
    });

    log(`add_reaction: #${seq} → ${emoji} on ${platformId}`);
    return ok(`Reaction queued for #${seq}`);
  },
};

export const setTyping: McpToolDefinition = {
  tool: {
    name: 'set_typing',
    description:
      'Keep the "typing…/writing…" indicator alive in the current conversation while a longer task runs. ' +
      'The platform clears the indicator a few seconds after your turn ends, so when you kick off a slow ' +
      'operation (e.g. start a background script that creates a file and summarises it) and then end your ' +
      'turn, call set_typing({ active: true }) first — the host keeps re-firing the indicator until your ' +
      'next message is delivered or a safety timeout elapses. A DETACHED background script cannot call MCP ' +
      'tools (those only run during your turn); from inside such a script run `nano-typing on` (and ' +
      '`nano-typing off` when done) instead. Call set_typing({ active: false }) to stop early. No-op on ' +
      'channels without a typing indicator.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        active: { type: 'boolean', description: 'true = keep the indicator alive; false = stop it now' },
        ttlSeconds: {
          type: 'integer',
          description: 'Optional safety cap in seconds before the indicator auto-stops (default 300, max 600)',
        },
      },
      required: ['active'],
    },
  },
  async handler(args) {
    const active = args.active as boolean;
    const session = getSessionRouting();
    if (!session.channel_type || !session.platform_id) {
      // No routable conversation (agent-shared / CLI / internal) — nothing to show.
      return ok('No typing indicator for this session (no channel routing).');
    }

    const content: Record<string, unknown> = {
      action: 'typing',
      state: active ? 'on' : 'off',
      channelType: session.channel_type,
      platformId: session.platform_id,
      threadId: session.thread_id,
    };
    if (active && typeof args.ttlSeconds === 'number') {
      content.ttlMs = Math.round(args.ttlSeconds * 1000);
    }

    writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify(content),
    });

    log(`set_typing: ${active ? 'on' : 'off'}`);
    return ok(active ? 'Typing indicator kept alive.' : 'Typing indicator stopped.');
  },
};

export const createGroup: McpToolDefinition = {
  tool: {
    name: 'create_group',
    description:
      'Create a new group chat on the current platform with you (the bot) as admin. Provide a `name` and ' +
      'optionally a list of `members` (platform identifiers, e.g. phone numbers like "+15551234567" for Signal). ' +
      "Optional `mode` sets how the new group is run: `ai` (default) wires it to you — you read and respond, and " +
      'it becomes addressable as a destination on your next session spawn. `irc` or `zero` create a **bot-only** ' +
      'group with **no AI ever**: NanoClaw is not wired and never sees its messages — the gateway host bot runs it ' +
      '(`irc` = responds to admin slash-commands; `zero` = announce-only / ignores all input). Use irc/zero to spin ' +
      'up a channel the AI should never read. You get a follow-up message with the outcome and new group id. ' +
      'Group-capable channels only (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        name: { type: 'string', description: 'Display name for the new group' },
        members: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional platform identifiers to add (e.g. "+15551234567" for Signal)',
        },
        mode: {
          type: 'string',
          enum: ['ai', 'irc', 'zero'],
          description: 'ai (default): wired to you. irc/zero: bot-only group, NanoClaw never wired or reads it.',
        },
      },
      required: ['name'],
    },
  },
  async handler(args) {
    const name = (args.name as string)?.trim();
    if (!name) return err('name is required');
    const members = Array.isArray(args.members) ? (args.members as unknown[]).filter((m) => typeof m === 'string') : [];
    const mode = args.mode === 'irc' || args.mode === 'zero' ? args.mode : 'ai';

    writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify({ action: 'create_group', name, members, mode }),
    });

    log(`create_group: "${name}" (${members.length} members, mode=${mode})`);
    return ok(
      mode === 'ai'
        ? `Group "${name}" creation queued — you'll get a follow-up message with the result.`
        : `Bot-only ("${mode}") group "${name}" creation queued — it will NOT be wired to you. Follow-up to come.`,
    );
  },
};

export const updateGroupMembers: McpToolDefinition = {
  tool: {
    name: 'update_group_members',
    description:
      'Add or remove (kick) members of an existing group you can message. `to` is the group destination name ' +
      '(omit it if the current conversation IS the group). `add` and/or `remove` are lists of platform ' +
      'identifiers (e.g. phone numbers like "+15551234567" for Signal); removing kicks them from the group. ' +
      'You get a follow-up message reporting the outcome. Only works on group destinations on group-capable ' +
      'channels (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Group destination name (optional if the current chat is the group)' },
        add: { type: 'array', items: { type: 'string' }, description: 'Members to add' },
        remove: { type: 'array', items: { type: 'string' }, description: 'Members to remove (kick)' },
      },
      required: [],
    },
  },
  async handler(args) {
    const add = Array.isArray(args.add) ? (args.add as unknown[]).filter((m) => typeof m === 'string') : [];
    const remove = Array.isArray(args.remove) ? (args.remove as unknown[]).filter((m) => typeof m === 'string') : [];
    if (add.length === 0 && remove.length === 0) return err('Specify at least one member to add or remove.');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);
    if (!routing.platform_id.startsWith('group:')) {
      return err(`"${routing.resolvedName}" is not a group — update_group_members only works on group destinations.`);
    }

    writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify({
        action: 'update_group_members',
        platformId: routing.platform_id,
        channelType: routing.channel_type,
        add,
        remove,
      }),
    });

    log(`update_group_members: ${routing.resolvedName} (+${add.length}/-${remove.length})`);
    return ok(`Member update queued for ${routing.resolvedName} — you'll get a follow-up with the result.`);
  },
};

export const sendVoice: McpToolDefinition = {
  tool: {
    name: 'send_voice',
    description:
      'Speak: synthesize `text` to audio with local TTS (Piper) and deliver it as a voice note. Use when a ' +
      'spoken reply is wanted instead of (or alongside) text. `to` is optional if you have one destination. ' +
      'Keep it reasonably short — it is read aloud. Offline/local; on channels without voice-note support the ' +
      'audio is delivered as a normal audio file.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        text: { type: 'string', description: 'The text to speak' },
        to: { type: 'string', description: 'Destination name. Optional if you have only one destination.' },
      },
      required: ['text'],
    },
  },
  async handler(args) {
    const text = (args.text as string)?.trim();
    if (!text) return err('text is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const piperBin = process.env.PIPER_BIN || 'piper';
    const piperModel = process.env.PIPER_MODEL || '/opt/piper/voices/en_GB-alba-medium.onnx';
    const espeakData = process.env.PIPER_ESPEAK_DATA;

    const id = generateId();
    const outboxDir = path.join('/workspace/outbox', id);
    const oggName = 'voice.ogg';
    const wavPath = path.join(os.tmpdir(), `tts-${id}.wav`);
    const oggPath = path.join(outboxDir, oggName);

    try {
      fs.mkdirSync(outboxDir, { recursive: true });
      // Piper reads text from stdin, writes a WAV.
      const piperArgs = ['--model', piperModel, '--output_file', wavPath];
      if (espeakData) piperArgs.push('--espeak_data', espeakData);
      execFileSync(piperBin, piperArgs, { input: text, stdio: ['pipe', 'ignore', 'pipe'] });
      // Convert to ogg/opus for a Signal voice note.
      execFileSync('ffmpeg', ['-y', '-i', wavPath, '-c:a', 'libopus', '-b:a', '32k', oggPath], { stdio: 'ignore' });
    } catch (e) {
      return err(`TTS synthesis failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      try {
        fs.unlinkSync(wavPath);
      } catch {
        /* best-effort */
      }
    }

    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ files: [oggName], voiceNote: true }),
    });

    log(`send_voice: ${id} → ${routing.resolvedName} (${text.length} chars)`);
    return ok(`Voice note sent to ${routing.resolvedName}.`);
  },
};

// ⛔ DO NOT ADD A MEMBER-LABEL PARAMETER (memberLabel / memberLabelEmoji) TO
// THIS TOOL OR ANY OTHER AGENT TOOL. The per-member label is owned by an
// external authority (the signal-gateway label sync) and exists to tell humans,
// honestly and out-of-band, whether an LLM is connected to a channel. An agent
// that could set its own label could lie about being an AI; the capability is
// kept entirely outside the agent's reach on purpose. The host adapter strips
// and refuses these keys defensively (see updateGroupSettings in signal.ts).
export const sendSong: McpToolDefinition = {
  tool: {
    name: 'send_song',
    description:
      'Sing! Synthesize the given lyrics as actually-SUNG audio (Bark) and deliver it as a voice note. Different ' +
      'from send_voice, which only speaks (plain Piper TTS) — this one carries a melody. Great for short, fun ' +
      'musical replies. ⏳ SLOW: generation is well slower than realtime (a short line can take a minute or two on ' +
      'this host) and the voice note arrives after a delay — so tell the user it is on its way, and call ' +
      'set_typing({ active: true }) before ending your turn so they see activity while it renders. Keep it SHORT ' +
      '(a line or two). `to` is optional with a single destination; `voice` is an optional Bark speaker preset ' +
      '(e.g. "v2/en_speaker_6"). Group/voice-capable channels (e.g. Signal); requires the Bark sidecar.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        text: { type: 'string', description: 'The lyrics to sing (keep it short — a line or two)' },
        to: { type: 'string', description: 'Destination name. Optional if you have only one destination.' },
        voice: { type: 'string', description: 'Optional Bark speaker preset, e.g. "v2/en_speaker_6"' },
      },
      required: ['text'],
    },
  },
  async handler(args) {
    const text = (args.text as string)?.trim();
    if (!text) return err('text is required');
    const voice = typeof args.voice === 'string' && args.voice.trim() ? args.voice.trim() : undefined;

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    writeMessageOut({
      id: generateId(),
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'song', text, ...(voice ? { voice } : {}) }),
    });

    log(`send_song: → ${routing.resolvedName} (${text.length} chars)`);
    return ok(
      `Song queued for ${routing.resolvedName}. It renders slowly (this host sings well slower than realtime), ` +
        `so the voice note will arrive after a delay — let the user know and consider set_typing.`,
    );
  },
};

export const updateGroup: McpToolDefinition = {
  tool: {
    name: 'update_group',
    description:
      'Change a group you can message: rename it, set its description, grant/revoke admin, or ban/unban people. ' +
      '`to` is the group destination name (omit if the current conversation IS the group). Provide any of: ' +
      '`name`, `description`, `addAdmins`, `removeAdmins`, `ban`, `unban` (the list fields take platform ids, ' +
      'e.g. phone numbers for Signal). To add/remove ordinary members use `update_group_members` instead. ' +
      'You can also control the group invite link: `link` ("enabled", "enabled-with-approval", or "disabled") ' +
      'and `resetLink` (regenerate the link URL). To read the current link, use `get_group_link`. ' +
      'You get a follow-up message with the outcome. Group-capable channels only (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Group destination name (optional if the current chat is the group)' },
        name: { type: 'string', description: 'New group name' },
        description: { type: 'string', description: 'New group description (empty string clears it)' },
        addAdmins: { type: 'array', items: { type: 'string' }, description: 'Members to promote to admin' },
        removeAdmins: { type: 'array', items: { type: 'string' }, description: 'Admins to demote' },
        ban: { type: 'array', items: { type: 'string' }, description: 'People to ban from the group' },
        unban: { type: 'array', items: { type: 'string' }, description: 'People to unban' },
        link: {
          type: 'string',
          enum: ['enabled', 'enabled-with-approval', 'disabled'],
          description: 'Group invite link state: on, on but admins approve joiners, or off',
        },
        resetLink: { type: 'boolean', description: 'Regenerate the invite link (invalidates the old URL)' },
      },
      required: [],
    },
  },
  async handler(args) {
    const strList = (v: unknown): string[] =>
      Array.isArray(v) ? (v as unknown[]).filter((x): x is string => typeof x === 'string') : [];
    const name = typeof args.name === 'string' ? args.name : undefined;
    const description = typeof args.description === 'string' ? args.description : undefined;
    const addAdmins = strList(args.addAdmins);
    const removeAdmins = strList(args.removeAdmins);
    const ban = strList(args.ban);
    const unban = strList(args.unban);
    const link =
      args.link === 'enabled' || args.link === 'enabled-with-approval' || args.link === 'disabled'
        ? args.link
        : undefined;
    const resetLink = args.resetLink === true;
    if (
      name === undefined &&
      description === undefined &&
      addAdmins.length === 0 &&
      removeAdmins.length === 0 &&
      ban.length === 0 &&
      unban.length === 0 &&
      link === undefined &&
      !resetLink
    ) {
      return err('Provide at least one change (name, description, addAdmins, removeAdmins, ban, unban, link, or resetLink).');
    }

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);
    if (!routing.platform_id.startsWith('group:')) {
      return err(`"${routing.resolvedName}" is not a group — update_group only works on group destinations.`);
    }

    writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify({
        action: 'update_group',
        platformId: routing.platform_id,
        channelType: routing.channel_type,
        name,
        description,
        addAdmins,
        removeAdmins,
        ban,
        unban,
        link,
        resetLink,
      }),
    });

    log(`update_group: ${routing.resolvedName}`);
    return ok(`Group update queued for ${routing.resolvedName} — you'll get a follow-up with the result.`);
  },
};

export const createPoll: McpToolDefinition = {
  tool: {
    name: 'create_poll',
    description:
      'Create a poll in the conversation (or a named destination) — members vote natively in the chat. ' +
      'Provide a `question` and at least 2 `options`. By default voters can pick multiple options; pass ' +
      '`multiple: false` for single-choice. (Note: reading the vote tallies back to you is not wired yet — ' +
      'this creates the poll.) Group-capable channels only (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        question: { type: 'string', description: 'The poll question' },
        options: { type: 'array', items: { type: 'string' }, description: 'Answer options (2+)' },
        to: { type: 'string', description: 'Destination name. Optional if you have only one destination.' },
        multiple: { type: 'boolean', description: 'Allow selecting multiple options (default true)' },
      },
      required: ['question', 'options'],
    },
  },
  async handler(args) {
    const question = (args.question as string)?.trim();
    if (!question) return err('question is required');
    const options = Array.isArray(args.options)
      ? (args.options as unknown[]).filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
      : [];
    if (options.length < 2) return err('provide at least 2 options');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const id = generateId();
    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'poll', question, options, multiple: args.multiple !== false }),
    });

    log(`create_poll: "${question}" (${options.length} options) → ${routing.resolvedName}`);
    return ok(`Poll sent to ${routing.resolvedName}.`);
  },
};

export const setGroupAvatar: McpToolDefinition = {
  tool: {
    name: 'set_group_avatar',
    description:
      "Set a group's avatar (the group photo) from an image file. `path` is the image (relative to " +
      '/workspace/agent/ or absolute); `to` is the group destination name (omit if the current chat IS the group). ' +
      'Use any image you have in your workspace — fetched, generated, or received. Group-capable channels only (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        path: { type: 'string', description: 'Image file path (relative to /workspace/agent/ or absolute)' },
        to: { type: 'string', description: 'Group destination name (optional if the current chat is the group)' },
      },
      required: ['path'],
    },
  },
  async handler(args) {
    const filePath = args.path as string;
    if (!filePath) return err('path is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);
    if (!routing.platform_id.startsWith('group:')) {
      return err(`"${routing.resolvedName}" is not a group — set_group_avatar only works on group destinations.`);
    }

    const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve('/workspace/agent', filePath);
    if (!fs.existsSync(resolvedPath)) return err(`File not found: ${filePath}`);

    const id = generateId();
    const filename = path.basename(resolvedPath);
    const outboxDir = path.join('/workspace/outbox', id);
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.copyFileSync(resolvedPath, path.join(outboxDir, filename));

    writeMessageOut({
      id,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'setAvatar', files: [filename] }),
    });

    log(`set_group_avatar: ${id} → ${routing.resolvedName} (${filename})`);
    return ok(`Group avatar update queued for ${routing.resolvedName}.`);
  },
};

export const getGroupAvatar: McpToolDefinition = {
  tool: {
    name: 'get_group_avatar',
    description:
      "Fetch a group's current avatar (the group photo) and save it into your workspace so you can Read/inspect it. " +
      '`to` is the group destination name (omit if the current chat IS the group). The call returns immediately; ' +
      "you'll get a **follow-up message** with the saved image path, or a note that no avatar is set — wait for it. " +
      'Group-capable channels only (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Group destination name (optional if the current chat is the group)' },
      },
      required: [],
    },
  },
  async handler(args) {
    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);
    if (!routing.platform_id.startsWith('group:')) {
      return err(`"${routing.resolvedName}" is not a group — get_group_avatar only works on group destinations.`);
    }

    writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify({
        action: 'get_group_avatar',
        platformId: routing.platform_id,
        channelType: routing.channel_type,
      }),
    });

    log(`get_group_avatar: ${routing.resolvedName}`);
    return ok(`Avatar fetch queued for ${routing.resolvedName} — you'll get a follow-up with the saved path.`);
  },
};

export const getGroupLink: McpToolDefinition = {
  tool: {
    name: 'get_group_link',
    description:
      "Fetch a group's invite link (the https://signal.group/... URL people use to join). `to` is the group " +
      'destination name (omit if the current chat IS the group). Returns immediately; you get a **follow-up ' +
      'message** with the link URL, or a note that the link is disabled (enable it with ' +
      '`update_group({ link: "enabled" })`). Group-capable channels only (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Group destination name (optional if the current chat is the group)' },
      },
      required: [],
    },
  },
  async handler(args) {
    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);
    if (!routing.platform_id.startsWith('group:')) {
      return err(`"${routing.resolvedName}" is not a group — get_group_link only works on group destinations.`);
    }

    writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify({
        action: 'get_group_link',
        platformId: routing.platform_id,
        channelType: routing.channel_type,
      }),
    });

    log(`get_group_link: ${routing.resolvedName}`);
    return ok(`Group link fetch queued for ${routing.resolvedName} — you'll get a follow-up with the URL.`);
  },
};

// Shared body for pin/unpin — both target a message by (author, timestamp) and
// accept the same dual id form as add_reaction (small = NanoClaw seq #N,
// 13-digit = platform/Signal timestamp straight from a notification).
function queuePinOp(op: 'pin' | 'unpin', args: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const seq = Number(args.messageId);
  if (!seq) return err('messageId is required');

  if (seq >= 1e12) {
    const routing = getSessionRouting();
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for platform-id ${op}`);
    }
    writeMessageOut({
      id: generateId(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: op, messageId: String(seq), ...extra }),
    });
    log(`${op}_message: platform-id ${seq}`);
    return ok(`${op === 'pin' ? 'Pin' : 'Unpin'} queued for message ${seq}`);
  }

  const platformId = getMessageIdBySeq(seq);
  if (!platformId) return err(`Message #${seq} not found`);
  const routing = getRoutingBySeq(seq);
  if (!routing || !routing.channel_type || !routing.platform_id) {
    return err(`Cannot determine destination for message #${seq}`);
  }
  writeMessageOut({
    id: generateId(),
    kind: 'chat',
    platform_id: routing.platform_id,
    channel_type: routing.channel_type,
    thread_id: routing.thread_id,
    content: JSON.stringify({ operation: op, messageId: platformId, ...extra }),
  });
  log(`${op}_message: #${seq} → ${platformId}`);
  return ok(`${op === 'pin' ? 'Pin' : 'Unpin'} queued for #${seq}`);
}

export const pinMessage: McpToolDefinition = {
  tool: {
    name: 'pin_message',
    description:
      'Pin a message to the top of a group (or chat) so members see it prominently. Pass the `messageId` (the ' +
      'numeric id shown for the message). Pins anyone\'s message, not just yours. Optional `durationSeconds` — ' +
      'how long it stays pinned; omit (or pass -1) for indefinitely. Group-capable channels (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages) to pin' },
        durationSeconds: { type: 'integer', description: 'How long to keep it pinned (seconds); -1 or omit = forever' },
      },
      required: ['messageId'],
    },
  },
  async handler(args) {
    const dur = Number(args.durationSeconds);
    const duration = Number.isFinite(dur) && dur > 0 ? dur : -1;
    return queuePinOp('pin', args, { duration });
  },
};

export const unpinMessage: McpToolDefinition = {
  tool: {
    name: 'unpin_message',
    description:
      'Unpin a previously pinned message. Pass the `messageId` (the numeric id shown for the message). ' +
      'Group-capable channels (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages) to unpin' },
      },
      required: ['messageId'],
    },
  },
  async handler(args) {
    return queuePinOp('unpin', args);
  },
};

export const deleteGroup: McpToolDefinition = {
  tool: {
    name: 'delete_group',
    description:
      '⚠️ DESTRUCTIVE, IRREVERSIBLE. Tear down a group: removes ALL other members, then you leave and forget it. ' +
      "Signal has no true \"delete\" (a group lives while anyone remains), so this empties it and you exit — it's the " +
      'closest thing. Also unwires the group from you in NanoClaw. `to` is the group destination (omit if the current ' +
      'chat IS the group). You MUST pass `confirm: true`, AND a human owner/admin must approve the card this raises ' +
      'before anything happens — it will not proceed on your say-so alone. Be sure you have the right group; there is ' +
      'no undo. To just exit a group without tearing it down, use `leave_group`. Group-capable channels (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Group destination name (optional if the current chat is the group)' },
        confirm: { type: 'boolean', description: 'Must be true to proceed — guards against accidental teardown' },
      },
      required: ['confirm'],
    },
  },
  async handler(args) {
    if (args.confirm !== true) {
      return err('delete_group is destructive and irreversible. Re-issue with confirm:true once you are certain.');
    }
    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);
    if (!routing.platform_id.startsWith('group:')) {
      return err(`"${routing.resolvedName}" is not a group — delete_group only works on group destinations.`);
    }

    writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify({
        action: 'delete_group',
        platformId: routing.platform_id,
        channelType: routing.channel_type,
      }),
    });

    log(`delete_group: ${routing.resolvedName} (confirmed)`);
    return ok(`Teardown of ${routing.resolvedName} queued — you'll get a follow-up with the result.`);
  },
};

export const leaveGroup: McpToolDefinition = {
  tool: {
    name: 'leave_group',
    description:
      'Leave a group: you quit and forget it, but the other members keep it — less drastic than `delete_group` ' +
      '(which empties it). Also unwires the group from you in NanoClaw. If you are the only admin, admin is handed ' +
      'to another member automatically so the exit is not blocked. `to` is the group destination (omit if the ' +
      'current chat IS the group). You get a follow-up message with the result. Group-capable channels (e.g. Signal).',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Group destination name (optional if the current chat is the group)' },
      },
      required: [],
    },
  },
  async handler(args) {
    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);
    if (!routing.platform_id.startsWith('group:')) {
      return err(`"${routing.resolvedName}" is not a group — leave_group only works on group destinations.`);
    }

    writeMessageOut({
      id: generateId(),
      kind: 'system',
      content: JSON.stringify({
        action: 'leave_group',
        platformId: routing.platform_id,
        channelType: routing.channel_type,
      }),
    });

    log(`leave_group: ${routing.resolvedName}`);
    return ok(`Leaving ${routing.resolvedName} — you'll get a follow-up with the result.`);
  },
};

registerTools([
  sendMessage,
  sendFile,
  editMessage,
  deleteMessage,
  addReaction,
  setTyping,
  createGroup,
  updateGroupMembers,
  updateGroup,
  sendVoice,
  sendSong,
  createPoll,
  setGroupAvatar,
  getGroupAvatar,
  getGroupLink,
  pinMessage,
  unpinMessage,
  deleteGroup,
  leaveGroup,
]);
