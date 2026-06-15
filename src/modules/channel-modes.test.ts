import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { getChannelMode, isAgentMuted } from './channel-modes.js';

describe('channel-modes', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-'));
    file = path.join(dir, 'channel-modes.json');
    process.env.SIGNAL_CHANNEL_MODES_FILE = file;
  });

  afterEach(() => {
    delete process.env.SIGNAL_CHANNEL_MODES_FILE;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  it('defaults to ai (never muted) when the file is absent', () => {
    expect(getChannelMode('signal', 'group:G1')).toBe('ai');
    expect(isAgentMuted('signal', 'group:G1')).toBe(false);
  });

  it('reads irc/zero by the bare group id (strips the group: prefix)', () => {
    fs.writeFileSync(file, JSON.stringify({ G1: 'irc', G2: 'zero' }));
    expect(getChannelMode('signal', 'group:G1')).toBe('irc');
    expect(getChannelMode('signal', 'group:G2')).toBe('zero');
    expect(isAgentMuted('signal', 'group:G1')).toBe(true);
    expect(isAgentMuted('signal', 'group:G2')).toBe(true);
  });

  it('unknown values and non-signal channels default to ai', () => {
    fs.writeFileSync(file, JSON.stringify({ G1: 'bogus', G3: 'zero' }));
    expect(getChannelMode('signal', 'group:G1')).toBe('ai');
    expect(isAgentMuted('discord', 'G3')).toBe(false); // mode store is signal-only
  });

  it('corrupt file falls back to ai', () => {
    fs.writeFileSync(file, '{ not json');
    expect(isAgentMuted('signal', 'group:G1')).toBe(false);
  });
});
