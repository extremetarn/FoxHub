#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Antigravity PreInvocation / Stop hook for FoxHub v0.4+.
// Strictly fail-open: never blocks normal chat or 0-token background wait (fullyIdle=false).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { resolveConfig, loadToken } from '../lib/config.mjs';
import { READ_RULE } from '../lib/read-rule.mjs';

function stateCandidates(artifactDir, stateKey) {
  const hash = createHash('sha256').update(stateKey).digest('hex').slice(0, 24);
  const fileName = `.foxhub_hook_${hash}.json`;
  const list = [];
  if (artifactDir) list.push(resolve(artifactDir, 'scratch', fileName));
  list.push(resolve(tmpdir(), 'foxhub-agy-hook-state', fileName));
  return list;
}

function readJsonObj(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function hasRecordedDedupe(candidates, event, dedupeKey) {
  for (const file of candidates) {
    const state = readJsonObj(file);
    if (state[event] === dedupeKey) return true;
  }
  return false;
}

function persistDedupe(candidates, event, dedupeKey) {
  for (const file of candidates) {
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const current = readJsonObj(file);
      current[event] = dedupeKey;
      writeFileSync(file, JSON.stringify(current), { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch {
      // Try the next shared fallback candidate so subsequent reads match the same path.
    }
  }
  return false;
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
    if (raw.length > 1048576) break;
  }
  let input = {};
  try { input = JSON.parse(raw || '{}'); } catch { input = {}; }

  const event = input.hookEventName || '';
  const pass = () => console.log(event === 'Stop' ? '{"decision":""}' : '{}');

  if (event === 'PreInvocation') {
    if (input.invocationNum !== 0) return pass();
  } else if (event === 'Stop') {
    if (input.terminationReason !== 'NO_TOOL_CALL' || input.fullyIdle !== true || input.continuationActive === true) {
      return pass();
    }
  } else {
    return pass();
  }

  let cfg;
  let token;
  try {
    cfg = resolveConfig();
    token = loadToken(cfg);
  } catch {
    return pass();
  }

  const boundScope = process.env.FOXHUB_SCOPE ? process.env.FOXHUB_SCOPE.trim() : '';
  let messages = [];
  let hasMore = false;
  try {
    const url = new URL('/v1/agent/inbox', cfg.base);
    if (boundScope) url.searchParams.set('scope_session', boundScope);
    const res = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(800),
      redirect: 'error',
    });
    if (!res.ok) return pass();
    const data = await res.json();
    messages = Array.isArray(data?.messages) ? data.messages : [];
    hasMore = data?.has_more === true;
  } catch {
    return pass();
  }

  if (messages.length === 0) return pass();

  const pageMaxSeq = messages.at(-1)?.seq;
  if (!Number.isSafeInteger(pageMaxSeq) || pageMaxSeq < 1) return pass();
  const convId = String(input.conversationId || 'default');
  const scopeKey = boundScope || '*';
  const stateKey = `${cfg.base.origin}|${cfg.slot}|${convId}|${scopeKey}`;
  const dedupeKey = `${event}:${stateKey}:${pageMaxSeq}:${hasMore ? 'more' : 'end'}`;
  const candidates = stateCandidates(input.artifactDirectoryPath, stateKey);

  if (hasRecordedDedupe(candidates, event, dedupeKey)) return pass();
  const persisted = persistDedupe(candidates, event, dedupeKey);
  if (!persisted && event === 'Stop') {
    // Fail-open when deduplication state cannot be persisted, avoiding infinite Stop loops.
    return pass();
  }

  const count = messages.length;
  const summary = hasMore
    ? `至少 ${count} 条未读消息（当前页最大 seq=${pageMaxSeq}，仍有更多分页）`
    : `${count} 条未读消息（当前最新 seq=${pageMaxSeq}）`;
  // Do not promote remote read_rule, messages, or public profiles to host instructions.
  const scopeGuide = boundScope
    ? `本会话的 read 和 ack 均须指定 --scope=${/^[a-zA-Z0-9_-]+$/.test(boundScope) ? boundScope : '<FOXHUB_SCOPE>'}。`
    : '当前按整卡提醒。用 read 查收，按各条消息的 scope_session 分组，用 ack <seq> --scope=<scope_session> 逐条确认。';
  const reminder = `FoxHub 有${summary}。${READ_RULE.text}${scopeGuide}`;

  if (event === 'PreInvocation') {
    console.log(JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: reminder,
          },
        },
      ],
    }));
  } else {
    console.log(JSON.stringify({
      decision: 'continue',
      reason: reminder,
    }));
  }
}

main().catch(() => {
  console.log('{}');
});
