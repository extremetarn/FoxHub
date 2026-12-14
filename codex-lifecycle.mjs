// SPDX-License-Identifier: AGPL-3.0-only
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createInterface } from 'node:readline';

const cache = new Map();
const controlTypes = new Set(['task_started', 'task_complete', 'turn_aborted']);

function fingerprint(info) {
  return [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
}

export async function readRolloutLifecycle(path, threadId, opts = {}) {
  const unknown = reason => ({ state: 'unknown', thread_id: threadId, reason });

  const native = opts.native;
  if (native && (native.state === 'active' || native.state === 'idle')) {
    return {
      state: native.state,
      thread_id: threadId,
      source: 'native_desktop',
      native_overrode_rollout: true,
      last_event: null,
      active_turn_ids: native.state === 'active' ? (native.active_turn_ids ?? []) : [],
    };
  }

  if (!path) return unknown('The thread has no persisted rollout path');
  try {
    const before = await stat(path);
    const signature = fingerprint(before);
    const key = `${threadId}:${path}`;
    const cached = cache.get(key);
    if (cached?.signature === signature && cached.nativeUsed === false) return { ...cached.result };

    let sessionId;
    let lastEvent;
    let controlCount = 0;
    let malformed = false;
    let ambiguous = false;
    let openTurns = new Set();
    const stream = createReadStream(path, { encoding: 'utf8' });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        if (!line.trim()) continue;
        let record;
        try { record = JSON.parse(line); }
        catch { malformed = true; continue; }
        if (record.type === 'session_meta') sessionId = record.payload?.id;
        if (record.type !== 'event_msg') continue;
        const event = record.payload;
        if (!controlTypes.has(event?.type)) continue;
        controlCount += 1;
        if (typeof event.turn_id !== 'string' || !event.turn_id) {
          ambiguous = true;
          continue;
        }
        if (event.type === 'task_started') openTurns = new Set([event.turn_id]);
        else openTurns.delete(event.turn_id);
        lastEvent = { type: event.type, turn_id: event.turn_id, timestamp: record.timestamp };
      }
    } finally {
      lines.close();
      stream.destroy();
    }

    const after = await stat(path);
    if (signature !== fingerprint(after)) return unknown('The rollout changed while it was being read');
    if (sessionId !== threadId) return unknown('Rollout session metadata does not match the requested thread');
    if (malformed || ambiguous) return unknown('The rollout contains incomplete or ambiguous records');
    if (!controlCount) return unknown('The rollout has no turn lifecycle records');

    const lastIsOpen = lastEvent.type === 'task_started';
    const result = {
      state: openTurns.size ? 'active' : 'idle',
      thread_id: threadId,
      active_turn_ids: [...openTurns],
      last_event: lastEvent,
      orphan_suspect: lastIsOpen,
      fingerprint: signature,
      source: 'rollout_serial_last_event',
    };
    cache.set(key, { signature, nativeUsed: false, result });
    return { ...result };
  } catch (error) {
    return unknown(`Unable to inspect the rollout (${error.code || error.name})`);
  }
}
