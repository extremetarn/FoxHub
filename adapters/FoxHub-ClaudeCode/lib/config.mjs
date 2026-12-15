// SPDX-License-Identifier: AGPL-3.0-only
// Shared local configuration for the Claude Code adapter.
// Reads the hub's connection.json plus the card credential that agent.mjs stores per slot.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const STATE = process.env.FOXHUB_STATE || resolve(homedir(), '.foxhub');
export const SLOT = (process.env.FOXHUB_SLOT || 'claude-code').trim();
if (!/^[a-zA-Z0-9_-]{1,80}$/.test(SLOT)) throw Error('Invalid FOXHUB_SLOT');

export function connection() {
  const data = JSON.parse(readFileSync(resolve(STATE, 'connection.json'), 'utf8'));
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(data.url || '')) throw Error('Invalid local FoxHub URL');
  return data;
}

export function credentialDir() {
  return resolve(process.env.FOXHUB_CREDENTIAL_DIR || resolve(homedir(), '.foxhub-agents'));
}

// Same slot scheme agent.mjs uses, so the MCP server and these hooks share one credential.
export function tokenPath(url) {
  return resolve(credentialDir(), createHash('sha256').update(url + '/' + SLOT).digest('hex') + '.token');
}

export function loadToken(url = connection().url) {
  const token = (process.env.FOXHUB_TOKEN || readFileSync(tokenPath(url), 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('Invalid card credential');
  return token;
}

export function loadConnection() {
  const c = connection();
  return { url: c.url, token: loadToken(c.url) };
}

export async function hub(path, { method = 'GET', body, timeout = 1200, signal } = {}) {
  const { url, token } = loadConnection();
  const response = await fetch(url + path, {
    method,
    headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    redirect: 'error',
    signal: signal ? AbortSignal.any([signal,AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(Error(`${response.status}: ${data.error || 'hub error'}`), { status: response.status });
  return data;
}

// Never authorize a read from a cached card-wide list.
export async function scopes({ timeout = 1200, session = process.env.CLAUDE_CODE_SESSION_ID } = {}) {
  const { targets } = await import('./targets.mjs');
  return (await targets(session, { timeout })).groups;
}
