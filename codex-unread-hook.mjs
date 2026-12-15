// SPDX-License-Identifier: AGPL-3.0-only
// This hook only checks the light. It never reads messages or acknowledges them.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

const events = new Set(['SessionStart', 'UserPromptSubmit', 'PostToolUse']);
const state = process.env.FOXHUB_STATE || join(homedir(), '.foxhub');
const digest = value => createHash('sha256').update(value).digest('hex');

async function json(stream) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    if ((size += chunk.length) > 4 * 1024 * 1024) return null;
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function status(session) {
  if (!isAbsolute(state) || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(state)) ||
      !lstatSync(state).isDirectory()) return;
  const file = join(state, 'connection.json');
  const info = lstatSync(file);
  if (!info.isFile() || info.nlink !== 1 || info.size > 65536) return;
  const {url, tokens} = JSON.parse(readFileSync(file, 'utf8'));
  const port = typeof url === 'string' && Number(/^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url)?.[1]);
  const token = tokens?.codex;
  if (!port || port > 65535 || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return;
  // A direct numeric loopback request cannot follow redirects or inherit a proxy.
  const response = await new Promise((resolve, reject) => {
    get({
      hostname:'127.0.0.1', port, agent:false, signal:AbortSignal.timeout(400),
      path:'/v1/status?scope_session=' + session + '&signal=1', headers:{authorization:'Bearer ' + token}
    }, resolve).once('error', reject);
  });
  if (response.statusCode !== 200) { response.destroy(); return; }
  const result = await json(response);
  if (result?.participant !== 'codex' || result.scope_session !== session ||
      !Number.isSafeInteger(result.unread_group) || result.unread_group < 1 ||
      (Array.isArray(result.directories) && !result.directories.length)) return;
  return {count:result.unread_group, latest:result.unread_latest_seq, port};
}

// Hook invocations run in separate processes. Keep one opaque stamp per
// session. A new seq always breaks the cooldown, even at the same unread count.
function recentlyShown(session, {port, latest}) {
  if (!Number.isSafeInteger(latest) || latest < 1) return false;
  const file = join(state, 'codex-unread-' + digest(session) + '.hint');
  const key = digest(port + '/' + latest);
  const stamp = 'foxhub-hint-v1:' + key;
  const temp = file + '.' + key.slice(0,16) + '.tmp';
  function seen() {
    const info = lstatSync(file, {throwIfNoEntry:false});
    if (!info) return false;
    if (!info.isFile() || info.nlink !== 1 || info.size !== stamp.length) return null;
    const old = readFileSync(file, 'utf8');
    if (!/^foxhub-hint-v1:[a-f0-9]{64}$/.test(old)) return null;
    const age = Date.now() - info.mtimeMs;
    return old === stamp && age >= -1 && age < 15000;
  }
  let staged = false;
  try {
    const prior = seen();
    if (prior !== false) return prior === true;
    writeFileSync(temp, stamp, {flag:'wx', mode:0o600});
    staged = true;
    // Parallel tools can finish together. Another hook may have just published.
    const raced = seen();
    if (raced !== false) return raced === true;
    renameSync(temp, file);
    staged = false;
  } catch (error) {
    if (error.code === 'EEXIST' && !staged) {
      try {
        const lock = lstatSync(temp, {throwIfNoEntry:false});
        if (!lock) return seen() === true;
        const age = Date.now() - lock.mtimeMs;
        return lock.isFile() && age >= -1 && age < 1000;
      } catch { return false; }
    }
    // An unavailable cache must not hide a real reminder.
  }
  finally { if (staged) try { unlinkSync(temp); } catch {} }
  return false;
}

async function main() {
  const input = await json(process.stdin);
  if (!events.has(input?.hook_event_name) || input.agent_id != null || input.agent_type != null) return;
  const {hook_event_name:hookEventName, session_id:session} = input;
  if (typeof session !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(session)) return;
  if (hookEventName === 'PostToolUse' && [input.tool_name, input.mcp_tool_name].some(
    name => typeof name === 'string' && /(?:^|[._/:])hub_[a-z_]+$/i.test(name))) return;
  const unread = await status(session);
  if (!unread || recentlyShown(session, unread)) return;
  const additionalContext = `[FoxHub] 亮灯即读。当前会话有 ${unread.count} 条定向群消息未读。请立即以 scope_session=${session} 调用 hub_read，沿游标读完各页正文和附件，逐条实际读完后再用同一会话调用 hub_ack。按原发送者协作，任务内分工无需重复确认，不自动转发。`;
  console.log(JSON.stringify({hookSpecificOutput:{hookEventName, additionalContext}}));
}

// No hook failure may block normal work or print a credential or tool payload.
setTimeout(() => process.exit(0), 1000).unref();
process.stdout.on('error', () => {});
main().catch(() => {});
