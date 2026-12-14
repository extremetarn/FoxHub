// SPDX-License-Identifier: AGPL-3.0-only
import { connect } from 'node:net';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export class CodexDesktopClient {
  constructor(state, { timeoutMs = 30000 } = {}) {
    this.registrationPath = process.env.FOXHUB_DESKTOP_CONFIG ? resolve(process.env.FOXHUB_DESKTOP_CONFIG) : null;
    this.timeoutMs = timeoutMs;
  }

  registration(threadId) {
    if (!this.registrationPath) return null;
    try {
      const record = JSON.parse(readFileSync(this.registrationPath, 'utf8'));
      if (!record.threadId || !record.pipePath || !record.sourceTurnId) return null;
      if (threadId && !/^[a-f0-9-]{36}$/i.test(threadId)) return null;
      if (process.platform !== 'win32' || !/^\\\\\.\\pipe\\codex-app-tools-[a-f0-9-]+$/i.test(record.pipePath)) return null;
      return record;
    } catch { return null; }
  }

  available(threadId) {
    return this.registration(threadId) !== null;
  }

  async send({ threadId, text, callId }) {
    const result = await this.invoke('send_message_to_thread', { hostId: 'local', threadId, prompt: text }, callId);
    if (result.threadId !== threadId) throw new Error('Unknown desktop send outcome: target receipt is missing');
    return result;
  }

  async invoke(tool, args, callId = randomUUID()) {
    const registration = this.registration();
    if (!registration) throw Object.assign(new Error('Desktop chat registration is unavailable'), { beforeSend: true });
    const request = {
      id: callId,
      jsonrpc: '2.0',
      method: 'tools/call',
      params: {
        callerSource: 'codex',
        callId,
        namespace: 'codex_app',
        tool,
        threadId: registration.sourceThreadId || registration.threadId,
        turnId: registration.sourceTurnId,
        arguments: args,
      },
    };
    const result = await this.request(registration.pipePath, request);
    if (result?.success !== true) {
      const reason = result?.contentItems?.filter(item => item.type === 'inputText').map(item => item.text).join('\n');
      throw Object.assign(new Error(reason || 'Desktop app tool rejected the request'), { nativeRejected: true });
    }
    for (const item of result.contentItems || []) {
      if (item.type !== 'inputText') continue;
      try { return JSON.parse(item.text); }
      catch { /* Other app-tool content may accompany the JSON result. */ }
    }
    throw new Error('Unknown desktop app-tool outcome: structured receipt is missing');
  }

  request(pipePath, request) {
    return new Promise((resolveResult, reject) => {
      const socket = connect(pipePath);
      let buffer = Buffer.alloc(0);
      let sent = false;
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error);
        else resolveResult(result);
      };
      const transportError = error => {
        const message = sent ? `Unknown desktop send outcome: ${error.message}` : `Desktop connection unavailable: ${error.message}`;
        const failure = new Error(message);
        failure.beforeSend = !sent;
        finish(failure);
      };
      const timer = setTimeout(() => transportError(new Error('native pipe timeout')), this.timeoutMs);
      socket.on('error', transportError);
      socket.on('close', () => { if (!settled) transportError(new Error('native pipe closed')); });
      socket.on('connect', () => {
        const payload = Buffer.from(JSON.stringify(request));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(payload.length);
        sent = true;
        socket.write(Buffer.concat([header, payload]));
      });
      socket.on('data', data => {
        buffer = Buffer.concat([buffer, data]);
        while (buffer.length >= 4) {
          const length = buffer.readUInt32LE(0);
          if (length > 8 * 1024 * 1024) return transportError(new Error('native pipe frame exceeds limit'));
          if (buffer.length < length + 4) return;
          let response;
          try { response = JSON.parse(buffer.subarray(4, length + 4)); }
          catch { return transportError(new Error('invalid native pipe response')); }
          buffer = buffer.subarray(length + 4);
          if (response.id !== request.id) continue;
          if (response.error) return finish(new Error(`Unknown desktop send outcome: ${response.error.message}`));
          return finish(null, response.result);
        }
      });
    });
  }
}
