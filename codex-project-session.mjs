// SPDX-License-Identifier: AGPL-3.0-only
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { isAbsolute, normalize, resolve } from 'node:path';
import { CodexRpc } from './codex-rpc.mjs';

function pathKey(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) return null;
  const path = normalize(value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')).replace(/[\\/]$/, '');
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

// The desktop selector is host-wide, not proof of permission for a project.
// Read only the selector, and do not guess which desktop account is active.
export function desktopSelection(home = process.env.CODEX_HOME || resolve(homedir(), '.codex')) {
  let db;
  try {
    db = new DatabaseSync(resolve(home, '.codex-global-state.sqlite'), { readOnly: true });
    const rows = db.prepare("SELECT value FROM settings WHERE scope LIKE 'electron-owner-atoms:%' AND key=? LIMIT 2")
      .all('permission-selection-by-host-id:local');
    if (rows.length !== 1) return null;
    const selection = JSON.parse(rows[0].value);
    return selection.kind === 'agent-mode' ? selection.agentMode : null;
  } catch { return null; }
  finally { db?.close(); }
}

// config/read merges user, managed and project layers for this exact cwd.
// Never manufacture access from a trust entry, conversation history or a group prompt.
export function projectPolicy(cwd, { config, layers, origins }, selection) {
  const key = pathKey(cwd);
  const user = layers?.find(layer => layer.name?.type === 'user' && !layer.disabledReason)?.config;
  const trusted = projects => Object.entries(projects ?? {}).some(([dir, settings]) =>
    pathKey(dir) === key && settings?.trust_level === 'trusted');
  if (!key || !trusted(user?.projects) || !trusted(config?.projects)) return null;
  if (config.default_permissions || config.profile) return {};
  if (config.sandbox_mode === 'danger-full-access') {
    // Do not let a repository config select full access. Codex remains the
    // authority for the sandbox and all explicit approval policies.
    if (user.sandbox_mode !== config.sandbox_mode || origins?.sandbox_mode?.name?.type !== 'user') return null;
    if (selection !== 'full-access') return null;
    if (config.approval_policy == null && !origins?.approval_policy) return { approvalPolicy: 'never' };
  }
  return config.sandbox_mode || config.approval_policy ? {} : null;
}

async function matchingProject(rpc, cwd) {
  // Legacy desktop project IDs differ from app-server IDs. Resolve by exact
  // local root only. Parent directories, duplicates and multi-root projects
  // cannot be used as evidence of the requested workspace.
  const matches = [], seen = new Set();
  let cursor;
  do {
    const page = await rpc.call('project/list', { limit: 100, ...(cursor ? { cursor } : {}) });
    for (const item of page.data) {
      if (item.roots?.some(root => pathKey(root.path) === pathKey(cwd))) matches.push(item);
    }
    cursor = page.nextCursor;
    if (seen.has(cursor) || matches.length > 1) return null;
    seen.add(cursor);
  } while (cursor);
  return matches.length === 1 && matches[0].roots.length === 1 ? matches[0].id : null;
}

export class CodexProjectSession {
  constructor({ connect = () => new CodexRpc(), selection = desktopSelection } = {}) {
    this.connect = connect;
    this.selection = selection;
  }

  async prepare(project) {
    const cwd = project.path;
    if (project.host_id !== 'local' || !pathKey(cwd)) return null;
    const rpc = this.connect();
    let ready = false;
    try {
      await rpc.start();
      const settings = await rpc.call('config/read', { cwd, includeLayers: true });
      const policy = projectPolicy(cwd, settings, this.selection());
      if (!policy) return null;
      const projectId = await matchingProject(rpc, cwd);
      if (!projectId) return null;
      ready = true;
      return { rpc, params: { cwd, projectId, ...policy } };
    } catch {
      // Compatibility with desktop-only installations and older CLIs. No
      // thread/start or turn/start has occurred at this point.
      return null;
    } finally { if (!ready) rpc.close(); }
  }

  async create(project, { prompt, title, requestId, remember }) {
    const plan = await this.prepare(project);
    if (!plan) return null;
    const { rpc, params } = plan;
    // Once thread/start is attempted, never create another thread via the
    // desktop on error. Keep this writer only through the initial turn.
    let threadId, handedOff = false, releasing = false, timer;
    const release = async () => {
      if (releasing) return;
      releasing = true;
      clearTimeout(timer);
      rpc.off('notification', notify);
      rpc.off('transport_closed', release);
      try { if (threadId) await rpc.call('thread/unsubscribe', { threadId }, 5000); }
      catch { /* Closing the private app-server also releases its writer. */ }
      finally { rpc.close(); }
    };
    let finished = false;
    const notify = ({method, params: event}) => {
      if (method !== 'turn/completed' || event.threadId !== threadId) return;
      finished = true;
      if (handedOff) void release();
    };
    try {
      const started = await rpc.call('thread/start', params);
      threadId = started.thread?.id;
      if (!threadId || started.thread.projectId !== params.projectId || pathKey(started.cwd) !== pathKey(params.cwd))
        throw Error('Codex 新建结果的项目或工作目录不匹配，未发送初始化消息');
      remember(threadId);
      rpc.on('notification', notify);
      rpc.once('transport_closed', release);
      const result = await rpc.call('turn/start', { threadId, clientUserMessageId: requestId,
        input: [{ type: 'text', text: prompt }] });
      if (!result.turn?.id) throw Error('Codex 初始化回执缺失，请核对新建会话');
      let warning = null;
      if (title) {
        try { await rpc.call('thread/name/set', { threadId, name: title }, 5000); }
        catch { warning = '会话已创建，名称设置未完成'; }
      }
      handedOff = true;
      if (finished || result.turn.status !== 'inProgress') await release();
      else if (!releasing) timer = setTimeout(release, 10 * 60 * 1000).unref();
      return { threadId, warning };
    } finally { if (!handedOff) await release(); }
  }

  async confirmed(threadId, marker) {
    const rpc = this.connect();
    try {
      await rpc.start();
      const { data } = await rpc.call('thread/turns/list', { threadId, limit: 5, sortDirection: 'asc', itemsView: 'full' });
      return data.some(t => t.items?.some(i => i.type === 'userMessage' &&
        i.content?.some(c => c.type === 'text' && c.text.startsWith(marker))));
    } finally { rpc.close(); }
  }
}
