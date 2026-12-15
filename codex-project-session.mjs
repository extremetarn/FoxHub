// SPDX-License-Identifier: AGPL-3.0-only
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { basename, isAbsolute, normalize, resolve } from 'node:path';
import { CodexRpc } from './codex-rpc.mjs';

function pathKey(value) {
  if (typeof value !== 'string' || !isAbsolute(value)) return null;
  const path = normalize(value.replace(/^\\\\\?\\(?=[a-z]:\\)/i, '')).replace(/[\\/]$/, '');
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

// A desktop mode is a local user preference. Project trust is checked separately.
export function desktopSelection(home = process.env.CODEX_HOME || resolve(homedir(), '.codex')) {
  let db;
  try {
    db = new DatabaseSync(resolve(home, '.codex-global-state.sqlite'), { readOnly: true });
    const rows = db.prepare(`SELECT scope,key,value FROM settings WHERE scope LIKE 'electron-owner-atoms:%'
      AND key IN ('permission-selection-by-host-id:local','agent-mode-by-host-id') LIMIT 3`).all();
    if (new Set(rows.map(row => row.scope)).size !== 1) return null;
    const selectors = rows.filter(row => row.key === 'permission-selection-by-host-id:local');
    if (selectors.length !== 1 || rows.length > 2) return null;
    const selection = JSON.parse(selectors[0].value);
    const modes = rows.find(row => row.key === 'agent-mode-by-host-id');
    if (modes && JSON.parse(modes.value)?.local !== selection.agentMode) return null;
    return selection.kind === 'agent-mode' ? selection.agentMode : null;
  } catch { return null; }
  finally { db?.close(); }
}

// config/read merges user, managed and project layers for this exact cwd.
// Never manufacture access from a trust entry, conversation history or a group prompt.
export function projectPolicy(cwd, { config, layers, origins }, selection, { allowDefaults = false } = {}) {
  const key = pathKey(cwd);
  const user = layers?.find(layer => layer.name?.type === 'user' && !layer.disabledReason)?.config;
  const trusted = projects => Object.entries(projects ?? {}).some(([dir, settings]) =>
    pathKey(dir) === key && settings?.trust_level === 'trusted');
  if (!key || !trusted(user?.projects) || !trusted(config?.projects)) return null;
  if (config.default_permissions || config.profile) return {};
  const configured = name => config[name] != null || origins?.[name] != null ||
    layers.some(layer => !layer.disabledReason && layer.config?.[name] != null);
  const hasApproval = configured('approval_policy') || configured('approvals_reviewer');
  if (config.sandbox_mode === 'danger-full-access') {
    // Do not let a repository config select full access. Codex remains the
    // authority for the sandbox and all explicit approval policies.
    if (user.sandbox_mode !== config.sandbox_mode || origins?.sandbox_mode?.name?.type !== 'user') return null;
    if (selection !== 'full-access') return null;
    if (!hasApproval) return { approvalPolicy: 'never' };
  }
  // The desktop can store full access solely in its local selector. An independent
  // app-server otherwise starts with its own defaults. Leave configured policies
  // (including project and managed settings) in Codex's hands.
  const hasSandbox = ['sandbox_mode', 'default_permissions', 'profile', 'sandbox_workspace_write', 'permissions'].some(configured);
  if (selection === 'full-access' && origins && !hasApproval && !hasSandbox)
    return { sandbox: 'danger-full-access', approvalPolicy: 'never' };
  return config.sandbox_mode || config.approval_policy || allowDefaults ? {} : null;
}

// Use the same mapping for picker entries and the final preflight. A multi-root
// project can make a single-root entry ambiguous, even across separate pages.
async function localProjects(rpc) {
  const byRoot = new Map(), ids = new Set(), duplicateIds = new Set(), seen = new Set();
  let cursor;
  do {
    const page = await rpc.call('project/list', { limit: 100, ...(cursor ? { cursor } : {}) });
    for (const item of page.data) {
      if (!Array.isArray(item?.roots) || (item.hostId && item.hostId !== 'local')) continue;
      if (ids.has(item.id)) duplicateIds.add(item.id);
      ids.add(item.id);
      for (const root of item.roots) {
        const key = pathKey(root?.path);
        if (!key) continue;
        if (byRoot.has(key) || item.roots.length !== 1 || typeof item.id !== 'string' || !item.id.trim()) {
          byRoot.set(key, null);
          continue;
        }
        byRoot.set(key, {
          project_id: item.id, host_id: 'local', path: root.path,
          name: item.name || basename(root.path) || root.path,
        });
      }
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw Error('Codex 项目列表返回重复的分页游标');
    seen.add(cursor);
  } while (cursor);
  return [...byRoot.values()].filter(p => p && !duplicateIds.has(p.project_id));
}

export class CodexProjectSession {
  constructor({ connect = () => new CodexRpc(), selection = desktopSelection } = {}) {
    this.connect = connect;
    this.selection = selection;
  }

  async listProjects() {
    const rpc = this.connect();
    try {
      await rpc.start();
      return await localProjects(rpc);
    } catch (cause) {
      const reason = cause.code === 'ENOENT' ? '找不到 Codex CLI，请检查 FOXHUB_CODEX_EXE'
        : '请确认本机 Codex CLI 支持 project/list';
      throw Object.assign(Error(reason, { cause }), { status: 503 });
    } finally { rpc.close(); }
  }

  async prepare(project, { cliOnly = false } = {}) {
    const cwd = project.path;
    if (project.host_id !== 'local' || !pathKey(cwd)) return null;
    const rpc = this.connect();
    let ready = false;
    try {
      await rpc.start();
      // Desktop project IDs can differ from CLI IDs. A CLI selection must
      // still match both the exact root and the original app-server ID.
      const match = (await localProjects(rpc)).find(p => pathKey(p.path) === pathKey(cwd));
      if (!match || (cliOnly && match.project_id !== project.project_id)) return null;
      const settings = await rpc.call('config/read', { cwd, includeLayers: true });
      const policy = projectPolicy(cwd, settings, this.selection(), { allowDefaults: cliOnly });
      if (!policy) return null;
      ready = true;
      return { rpc, params: { cwd, projectId: match.project_id, ...policy } };
    } catch {
      // Compatibility with desktop-only installations and older CLIs. No
      // thread/start or turn/start has occurred at this point.
      return null;
    } finally { if (!ready) rpc.close(); }
  }

  async create(project, { prompt, title, requestId, remember, cliOnly = false }) {
    const plan = await this.prepare(project, { cliOnly });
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
      if (params.approvalPolicy === 'never' &&
          (started.approvalPolicy !== 'never' || started.sandbox?.type !== 'dangerFullAccess')) {
        throw Object.assign(Error('Codex 未确认继承桌面完全访问和免审批设置，未发送初始化消息，请检查项目权限或管理策略'), { beforeSend: true });
      }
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
