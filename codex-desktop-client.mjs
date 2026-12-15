// SPDX-License-Identifier: AGPL-3.0-only
import { connect } from 'node:net';
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const prefix = '\\\\.\\pipe\\';
const pipeName = /^codex-app-tools-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const offline = message => Object.assign(new Error(message), { beforeSend: true, status: 503 });

export class CodexDesktopClient {
  constructor(state, { timeoutMs = 30000, registrationPath = process.env.FOXHUB_DESKTOP_CONFIG,
    platform = process.platform, listPipes = () => readdirSync(prefix) } = {}) {
    this.registrationPath = registrationPath ? resolve(registrationPath) : null;
    this.platform = platform;
    this.listPipes = listPipes;
    this.timeoutMs = timeoutMs;
  }

  registration(threadId) {
    if (!this.registrationPath) return null;
    try {
      const record = JSON.parse(readFileSync(this.registrationPath, 'utf8'));
      if (!record.threadId || !record.pipePath || !record.sourceTurnId) return null;
      if (threadId && !/^[a-f0-9-]{36}$/i.test(threadId)) return null;
      if (this.platform !== 'win32' || !/^\\\\\.\\pipe\\codex-app-tools-[a-f0-9-]+$/i.test(record.pipePath)) return null;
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

  frame(registration, tool, args, callId) {
    return {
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
  }

  decode(result) {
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

  // Only a missing endpoint is recoverable. A busy, denied or timed-out
  // endpoint must not redirect a conversation to a different desktop.
  replacement(oldPath) {
    let names;
    try { names = this.listPipes(); }
    catch { throw offline('无法检查 Codex 桌面连接，请检查当前用户权限'); }
    const paths = [...new Set(names.filter(n => pipeName.test(n)).map(n => prefix + n.toLowerCase()))];
    if (paths.includes(oldPath.toLowerCase())) throw offline('Codex 桌面连接正在恢复，请稍后重试');
    if (paths.length > 1) throw offline('检测到多个 Codex 桌面实例，请重新登记目标实例');
    if (!paths.length) throw offline('Codex 桌面未连接，请先打开 Codex 客户端');
    return paths[0];
  }

  persist(original, pipePath) {
    const file = this.registrationPath;
    const temp = file + '.' + randomUUID() + '.tmp';
    let written = false;
    try {
      if (!lstatSync(file).isFile()) return;
      const current = readFileSync(file, 'utf8');
      if (JSON.stringify(JSON.parse(current)) !== JSON.stringify(original)) return;
      const updated = { ...original, pipePath, pipeUpdatedAt: new Date().toISOString() };
      writeFileSync(temp, JSON.stringify(updated, null, 2), { flag: 'wx', mode: 0o600 });
      written = true;
      if (readFileSync(file, 'utf8') !== current) return;
      renameSync(temp, file);
      written = false;
    } catch {
      // A read-only registration must never turn an accepted send into a retry.
    } finally {
      if (written) try { unlinkSync(temp); } catch {}
    }
  }

  async invoke(tool, args, callId = randomUUID()) {
    const original = this.registration();
    if (!original) throw offline('Codex 桌面连接未登记或配置无效');
    const frame = this.frame(original, tool, args, callId);
    try { return this.decode(await this.request(original.pipePath, frame)); }
    catch (error) {
      if (error.beforeSend !== true || error.code !== 'ENOENT') throw error;
    }
    const candidate = this.replacement(original.pipePath);
    // Check the original registration with a metadata-only request before
    // sending a prompt, a project path or any other operation to a new pipe.
    const threadId = frame.params.threadId;
    const probe = this.frame(original, 'read_thread', { hostId: 'local', threadId, includeTurns: false }, randomUUID());
    try {
      const { thread } = this.decode(await this.request(candidate, probe));
      if (thread?.id !== threadId || thread.hostId !== 'local') throw Error('registration mismatch');
    } catch { throw offline('无法核验原登记会话，请确认 Codex 已就绪或重新登记'); }
    const latest = this.registration();
    if (!latest || ![original.pipePath, candidate].includes(latest.pipePath) ||
        ['threadId','sourceThreadId','sourceTurnId'].some(k => original[k] !== latest[k]))
      throw offline('Codex 登记已变更，请刷新后重试');
    let receipt;
    try { receipt = this.decode(await this.request(candidate, frame)); }
    catch (error) {
      if (error.beforeSend === true) throw offline('Codex 桌面连接已中断，请稍后重试');
      throw error;
    }
    if (!receipt || typeof receipt !== 'object' ||
        (tool === 'send_message_to_thread' && receipt.threadId !== args.threadId) ||
        (tool === 'create_thread' && !receipt.threadId) ||
        (tool === 'list_projects' && !Array.isArray(receipt.projects)) ||
        (tool === 'list_threads' && !Array.isArray(receipt.threads)))
      throw Error('Unknown desktop app-tool outcome: invalid receipt');
    this.persist(original, candidate);
    return receipt;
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
        failure.code = error.code;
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
