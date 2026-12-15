#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Generic Antigravity <-> FoxHub v0.4+ CLI adapter & 0-token background wait listener.
import { readFileSync, statSync, mkdirSync, openSync, writeFileSync, closeSync, unlinkSync } from 'node:fs';
import { resolve, basename, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs, parseBool, resolveConfig, loadToken, reserveTokenSlot, apiRequest } from '../lib/config.mjs';
import { READ_RULE } from '../lib/read-rule.mjs';

const MAX_UPLOAD_BYTES = 200 * 1024 * 1024;

function printWithRule(data) {
  console.log(JSON.stringify({ ...data, read_rule: data.read_rule ?? READ_RULE }, null, 2));
}

function setIntroduction(card, introduction) {
  if (introduction === undefined) return;
  if (typeof introduction !== 'string' || introduction.length > 500) {
    throw new Error('Expected --introduction=<text> with at most 500 UTF-16 code units');
  }
  card.introduction = introduction;
}

function assertPositionalCount(positional, expected, usage) {
  if (positional.length !== expected) {
    throw new Error(`Unexpected arguments (${positional.length}, expected ${expected}). Usage: ${usage}`);
  }
}

function isPermanentWaitError(err) {
  if (err?.permanent) return true;
  const s = err?.status;
  return Number.isInteger(s) && s >= 400 && s < 500 && s !== 408 && s !== 429;
}

async function uploadFile(cfg, filePath, customName) {
  let st;
  try {
    st = statSync(filePath);
  } catch (err) {
    throw new Error(`Cannot access file ${filePath}: ${err.message}`);
  }
  if (!st.isFile() || st.size <= 0 || st.size > MAX_UPLOAD_BYTES) {
    throw new Error('Invalid file size (must be a regular file between 1B and 200MiB)');
  }
  const raw = readFileSync(filePath);
  const url = new URL('/v1/files', cfg.base);
  url.searchParams.set('name', customName || basename(filePath));
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${loadToken(cfg)}`,
      'content-type': 'application/octet-stream',
    },
    body: raw,
    signal: AbortSignal.timeout(60000),
    redirect: 'error',
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    throw Object.assign(new Error(`HTTP ${res.status}: ${data?.error || text}`), { status: res.status });
  }
  return data;
}

async function downloadFile(cfg, fileId, outPath, force = false) {
  if (!/^[a-f0-9-]{36}$/i.test(fileId || '')) throw new Error('Invalid file ID');
  const dest = resolve(outPath);
  if (!force) {
    let probeFd;
    try {
      mkdirSync(dirname(dest), { recursive: true });
      probeFd = openSync(dest, 'wx');
    } catch (err) {
      if (err.code === 'EEXIST') {
        throw new Error(`Destination already exists: ${dest} (pass --force or --force=true to overwrite)`);
      }
      throw err;
    } finally {
      if (probeFd !== undefined) closeSync(probeFd);
      if (probeFd !== undefined) {
        try { unlinkSync(dest); } catch { /* ignore */ }
      }
    }
  }

  const url = new URL(`/v1/files/${fileId}/download`, cfg.base);
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${loadToken(cfg)}` },
    signal: AbortSignal.timeout(60000),
    redirect: 'error',
  });
  if (!res.ok) {
    throw Object.assign(new Error(`HTTP ${res.status}: download failed`), { status: res.status });
  }
  const buf = Buffer.from(await res.arrayBuffer());
  mkdirSync(dirname(dest), { recursive: true });
  let fd;
  let wrote = false;
  try {
    fd = openSync(dest, force ? 'w' : 'wx');
    writeFileSync(fd, buf);
    wrote = true;
    return { saved: dest, bytes: buf.length };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    if (!force && fd !== undefined && !wrote) {
      try { unlinkSync(dest); } catch { /* ignore */ }
    }
  }
}

async function resolveScope(cfg, explicitScope) {
  if (explicitScope) return explicitScope;
  const me = await apiRequest(cfg, '/v1/agent/me');
  const groups = me.groups || [];
  if (groups.length === 1 && groups[0].scope) return groups[0].scope;
  if (groups.length === 0) throw new Error('Not joined to any FoxHub group yet');
  const summary = groups.map(g => `${g.name}(${g.scope})`).join(', ');
  throw new Error(`Multiple groups joined; pass --scope=<scope>. Groups: ${summary}`);
}

function readStdinIfPiped() {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf8').replace(/^\uFEFF/, '').trim();
  } catch {
    return '';
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const { positional, flags } = parseArgs(rest);

async function main() {
  const cfg = resolveConfig({ url: flags.url, slot: flags.slot });

  switch (cmd) {
    case 'health': {
      assertPositionalCount(positional, 0, 'health [--url=...]');
      console.log(JSON.stringify(await apiRequest(cfg, '/health', { auth: false }), null, 2));
      break;
    }
    case 'status': {
      assertPositionalCount(positional, 0, 'status [--url=...] [--slot=...]');
      printWithRule(await apiRequest(cfg, '/v1/agent/me'));
      break;
    }
    case 'colleagues': {
      const [action = 'preview'] = positional;
      const { scope: scope_session, revision } = flags;
      if (positional.length > 1 || !['preview', 'claim', 'sync', 'forget'].includes(action) ||
          Object.keys(flags).some(k => !['scope', 'revision', 'url', 'slot'].includes(k)) ||
          typeof scope_session !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(scope_session)) {
        throw new Error('Usage: colleagues [preview|claim|sync|forget] --scope=<scope_session> [--revision=...]');
      }
      if ((action === 'claim' || revision !== undefined) &&
          (typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision))) {
        throw new Error('Use --revision=<directory.revision> from the previous colleagues preview');
      }
      // The Hub selects the current identity's private file. No client path is accepted.
      const result = await apiRequest(cfg, '/v1/agent/colleagues', {
        method: 'POST', body: { scope_session, action, revision },
      });
      console.log(JSON.stringify(result, null, 2));
      break;
    }
    case 'register': {
      assertPositionalCount(positional, 0, 'register --name=<display_name> [--introduction=...] [--wake=true|false] [--slot=...]');
      let payload = {};
      const stdinRaw = readStdinIfPiped();
      if (stdinRaw) {
        const parsed = JSON.parse(stdinRaw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Expected a JSON card object on stdin');
        }
        payload = parsed;
      }
      if (flags.id !== undefined) payload.id = String(flags.id);
      if (flags.name !== undefined) payload.name = String(flags.name);
      if (flags.profile !== undefined) payload.profile = String(flags.profile);
      setIntroduction(payload, flags.introduction !== undefined ? flags.introduction : payload.introduction);
      if (flags.access !== undefined) payload.access = String(flags.access);
      if (flags.signal !== undefined) payload.signal = String(flags.signal);
      if (flags.wake !== undefined) payload.wake = parseBool(flags.wake);
      if (flags['project-source'] !== undefined) payload.project_source = String(flags['project-source']);
      if (!payload.name) {
        throw new Error('Usage: register --name=<display_name> [--id=agent-...] [--introduction=...] [--profile=...] [--access=mcp|http] [--signal=wait|pull] [--wake=true|false] [--slot=...]');
      }
      if (payload.access === undefined) payload.access = 'mcp';
      if (payload.signal === undefined) payload.signal = 'wait';
      if (payload.wake === undefined) payload.wake = payload.signal === 'wait';

      const reservation = reserveTokenSlot(cfg);
      let remoteAccepted = false;
      let result;
      try {
        result = await apiRequest(cfg, '/v1/agent/register', {
          method: 'POST',
          body: payload,
          auth: false,
        });
        remoteAccepted = true;
        const savedPath = reservation.commit(result.token);
        printWithRule({
          card: result.card,
          groups: [],
          read_rule: result.read_rule,
          slot: cfg.slot,
          credential_file: savedPath,
          next: 'Ask the FoxHub owner to invite this card into a group.',
        });
      } catch (err) {
        if (remoteAccepted) {
          throw new Error(
            `FoxHub registered the card, but saving its token failed (${err.message}). ` +
            `Remove the unused card from FoxHub panel or inspect ${cfg.credDir}, then retry with a new --slot=<slot>.`
          );
        }
        if (!err?.status) {
          throw new Error(
            `Registration ended with uncertain remote state (${err.message}). ` +
            `Check FoxHub panel to verify whether the card was created before retrying.`
          );
        }
        throw err;
      } finally {
        reservation.release();
      }
      break;
    }
    case 'upload': {
      assertPositionalCount(positional, 1, 'upload <path> [--name=...]');
      console.log(JSON.stringify(await uploadFile(cfg, positional[0], flags.name), null, 2));
      break;
    }
    case 'download': {
      assertPositionalCount(positional, 2, 'download <file_id> <out_path> [--force|--force=true|false]');
      const [fileId, outPath] = positional;
      const force = parseBool(flags.force, false);
      console.log(JSON.stringify(await downloadFile(cfg, fileId, outPath, force), null, 2));
      break;
    }
    case 'read': {
      assertPositionalCount(positional, 0, 'read [--scope=...] [--after=N]');
      const query = {};
      if (flags.scope) query.scope_session = flags.scope;
      if (flags.after !== undefined) {
        const afterNum = Number(flags.after);
        if (!Number.isSafeInteger(afterNum) || afterNum < 0) {
          throw new Error('Invalid --after cursor (expected non-negative safe integer)');
        }
        query.after = afterNum;
      }
      printWithRule(await apiRequest(cfg, '/v1/agent/inbox', { query }));
      break;
    }
    case 'ack': {
      const seqs = positional.map(Number);
      if (!seqs.length || seqs.some(n => !Number.isSafeInteger(n) || n <= 0)) {
        throw new Error('Usage: ack <seq> [seq2 ...] [--scope=...]');
      }
      const scope = await resolveScope(cfg, flags.scope);
      const results = [];
      for (const seq of seqs) {
        results.push(await apiRequest(cfg, '/v1/agent/ack', {
          method: 'POST',
          body: { scope_session: scope, seq },
        }));
      }
      console.log(JSON.stringify({ acked: seqs, scope_session: scope, count: results.length }, null, 2));
      break;
    }
    case 'send': {
      const scope = await resolveScope(cfg, flags.scope);
      let bodyText = positional.join(' ');
      if (flags.file) bodyText = readFileSync(flags.file, 'utf8');
      if (!bodyText) {
        throw new Error('Usage: send [<text>] [--file=path] [--attach=p1,p2] [--file-ids=id1,id2] [--scope=...] [--mentions=id1,id2|none] [--key=...]');
      }
      const mentions = flags.mentions === undefined || flags.mentions === '' || flags.mentions === 'none'
        ? []
        : String(flags.mentions).split(',').map(s => s.trim()).filter(Boolean);
      const fileIds = [];
      if (flags['file-ids']) {
        fileIds.push(...String(flags['file-ids']).split(',').map(s => s.trim()).filter(Boolean));
      }
      if (flags.attach) {
        const paths = String(flags.attach).split(',').map(s => s.trim()).filter(Boolean);
        for (const p of paths) {
          const uploaded = await uploadFile(cfg, p);
          if (uploaded?.file?.id) fileIds.push(uploaded.file.id);
        }
      }
      const key = flags.key || `agy-${Date.now()}-${randomUUID().slice(0, 8)}`;
      const payload = { scope_session: scope, body: bodyText, mentions, idempotency_key: key };
      if (fileIds.length > 0) payload.file_ids = fileIds;
      const res = await apiRequest(cfg, '/v1/agent/send', { method: 'POST', body: payload });
      console.log(JSON.stringify(res, null, 2));
      break;
    }
    case 'wait': {
      assertPositionalCount(positional, 0, 'wait [--scope=...] [--timeout=sec]');
      const timeoutSec = flags.timeout === undefined ? 0 : Number(flags.timeout);
      if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
        throw new Error('Invalid --timeout value (expected finite non-negative number of seconds)');
      }
      loadToken(cfg);

      const hasDeadline = timeoutSec > 0;
      const deadline = hasDeadline ? Date.now() + timeoutSec * 1000 : Infinity;
      const remainingMs = () => (hasDeadline ? Math.max(0, deadline - Date.now()) : Infinity);

      // Forward the current scoped directory and pagination, never the private profile.
      let metadata = {};
      function reportPage({ messages, directories, read_rule, has_more, next_cursor }, via) {
        metadata = { directories, read_rule };
        if (!Array.isArray(messages) || !messages.length) return false;
        printWithRule({ woke: true, via, count: messages.length, messages, has_more, next_cursor, ...metadata });
        return true;
      }

      let prechecked = false;
      while (!prechecked && Date.now() < deadline) {
        const rem = remainingMs();
        if (rem <= 0) break;
        try {
          const preQuery = {};
          if (flags.scope) preQuery.scope_session = flags.scope;
          const pre = await apiRequest(cfg, '/v1/agent/inbox', {
            query: preQuery,
            timeoutMs: Math.min(5000, rem),
          });
          if (reportPage(pre, 'inbox-precheck')) return;
          prechecked = true;
        } catch (err) {
          if (isPermanentWaitError(err)) throw err;
          const pauseMs = Math.min(2000, remainingMs());
          if (pauseMs <= 0) break;
          await delay(pauseMs);
        }
      }

      while (prechecked && Date.now() < deadline) {
        const rem = remainingMs();
        if (rem <= 0) break;
        const remainSec = hasDeadline ? Math.max(1, Math.min(25, Math.ceil(rem / 1000))) : 25;
        const reqTimeoutMs = hasDeadline ? Math.min(rem, (remainSec + 15) * 1000) : (remainSec + 15) * 1000;
        try {
          const query = { timeout: remainSec };
          if (flags.scope) query.scope_session = flags.scope;
          const res = await apiRequest(cfg, '/v1/agent/wait', {
            query,
            timeoutMs: reqTimeoutMs,
          });
          if (reportPage(res)) return;
        } catch (err) {
          if (isPermanentWaitError(err)) throw err;
          const pauseMs = Math.min(2000, remainingMs());
          if (pauseMs <= 0) break;
          await delay(pauseMs);
        }
      }

      printWithRule({ woke: false, timed_out: true, timeout_sec: timeoutSec, ...metadata });
      break;
    }
    case 'tune': {
      assertPositionalCount(positional, 0, 'tune [--name=...] [--introduction=...] [--profile=...] [--signal=...] [--wake=true|false] [--project-source=none|published|host]');
      const me = await apiRequest(cfg, '/v1/agent/me');
      const revision = me.card?.revision;
      if (!revision) throw new Error('Missing card revision');
      const patch = { revision };
      if (flags.name !== undefined) patch.name = String(flags.name);
      setIntroduction(patch, flags.introduction);
      if (flags.profile !== undefined) patch.profile = String(flags.profile);
      if (flags.signal !== undefined) patch.signal = String(flags.signal);
      if (flags.wake !== undefined) patch.wake = parseBool(flags.wake);
      if (flags['project-source'] !== undefined) patch.project_source = String(flags['project-source']);
      printWithRule(await apiRequest(cfg, '/v1/agent/me', { method: 'POST', body: patch }));
      break;
    }
    default:
      throw new Error(`Unknown command: ${cmd}. Use: health|status|colleagues|upload|download|read|ack|send|wait|tune|register`);
  }
}

main().catch(err => {
  console.error(err.message);
  process.exit(1);
});
