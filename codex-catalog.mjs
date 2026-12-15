// SPDX-License-Identifier: AGPL-3.0-only
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { STATE } from './config.mjs';
import { resolve } from 'node:path';
import { CodexDesktopClient } from './codex-desktop-client.mjs';
import { CodexProjectSession } from './codex-project-session.mjs';

const now = () => new Date().toISOString();
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const defaultPrompt = '请确认此项目会话已就绪，并等待后续消息。';

export class CodexCatalog {
  constructor({ state, desktop = new CodexDesktopClient(state), projectSession = new CodexProjectSession() }) {
    this.desktop = desktop;
    this.projectSession = projectSession;
    // An explicitly configured desktop remains authoritative on errors.
    this.cliOnly = desktop.registrationPath === null;
    this.ownerId = randomUUID();
    this.recoveries = new Map();
    this.db = new DatabaseSync(resolve(state, 'codex-project-creations.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS creations (
        request_id TEXT PRIMARY KEY, idempotency_key TEXT UNIQUE NOT NULL,
        content_hash TEXT NOT NULL, project_id TEXT NOT NULL, state TEXT NOT NULL,
        session_id TEXT, workspace TEXT NOT NULL, error TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
    for (const column of ['creation_prompt TEXT', 'requested_title TEXT', 'owner_id TEXT', 'owner_expires_at INTEGER', 'pending_thread_id TEXT']) {
      const name = column.split(' ')[0];
      if (!this.db.prepare('PRAGMA table_info(creations)').all().some(field => field.name === name)) {
        try {
          this.db.exec(`ALTER TABLE creations ADD COLUMN ${column}`);
        } catch (error) {
          if (!this.db.prepare('PRAGMA table_info(creations)').all().some(field => field.name === name)) throw error;
        }
      }
    }
  }

  async listProjects() {
    if (this.cliOnly) return { projects: await this.projectSession.listProjects() };
    const data = await this.desktop.invoke('list_projects', {});
    return { projects: (data.projects || []).filter(project => project.projectKind === 'local' && project.hostId === 'local').map(project => ({
      project_id: project.projectId,
      name: project.label,
      path: project.path,
      host_id: project.hostId,
    })) };
  }

  async project(projectId) {
    if (typeof projectId !== 'string' || !projectId) fail(400, '请选择一个 Codex 项目');
    const project = (await this.listProjects()).projects.find(item => item.project_id === projectId);
    if (!project) fail(404, '所选 Codex 项目已不可用，请刷新列表');
    return project;
  }

  async listSessions({ project_id, cursor, limit = 50 } = {}) {
    const project = project_id ? await this.project(project_id) : null;
    const size = Number(limit);
    if (!Number.isSafeInteger(size) || size < 1 || size > 50) fail(400, 'Invalid session list limit');
    const data = await this.desktop.invoke('list_threads', {
      mode: 'history', hostId: 'local', source: 'codex', limit: size,
      ...(cursor ? { cursor } : {}),
    });
    return {
      sessions: (data.threads || []).filter(thread => thread.kind === 'codex' && (!project || thread.projectId === project.project_id)).map(thread => ({
        session_id: thread.id,
        title: thread.title,
        project_id: thread.projectId,
        workspace: thread.cwd,
        status: thread.status,
      })),
      next_cursor: data.nextCursor || null,
    };
  }

  public(row) {
    if (!row) fail(404, '找不到这条新建请求');
    return { request_id: row.request_id, state: row.state, session_id: row.session_id,
      project_id: row.project_id, workspace: row.workspace, error: row.error };
  }

  getCreation(requestId) {
    const row = this.db.prepare('SELECT * FROM creations WHERE request_id=?').get(requestId);
    if (row?.state === 'creating' && (row.owner_expires_at ?? Date.parse(row.updated_at) + 60000) < Date.now()) {
      this.db.prepare("UPDATE creations SET state='unknown',error='创建回执中断，正在核对原生会话',updated_at=? WHERE request_id=? AND state='creating'")
        .run(now(), requestId);
      return this.public(this.db.prepare('SELECT * FROM creations WHERE request_id=?').get(requestId));
    }
    return this.public(row);
  }

  async lookupCreation(idempotencyKey) {
    const row = this.db.prepare('SELECT request_id FROM creations WHERE idempotency_key=?').get(idempotencyKey);
    return row ? this.reconcileCreation(row.request_id) : null;
  }

  async reconcileCreation(requestId) {
    const current = this.getCreation(requestId);
    const row = this.db.prepare('SELECT * FROM creations WHERE request_id=?').get(requestId);
    if (!['creating', 'unknown'].includes(current.state) || !row.creation_prompt) return current;
    if (row.state === 'creating' && row.owner_id === this.ownerId) return current;
    if (!this.recoveries.has(requestId)) {
      this.recoveries.set(requestId, this.findCreatedSession(row).finally(() => this.recoveries.delete(requestId)));
    }
    await this.recoveries.get(requestId);
    return this.getCreation(requestId);
  }

  async findCreatedSession(row) {
    const marker = `[FoxHub creation_id=${row.request_id}]`;
    const matches = new Set();
    const seenCursors = new Set();
    let cursor;
    try {
      if (row.pending_thread_id) {
        if (await this.projectSession.confirmed(row.pending_thread_id, marker))
          this.db.prepare("UPDATE creations SET state='created',session_id=pending_thread_id,error=NULL,updated_at=? WHERE request_id=? AND session_id IS NULL")
            .run(now(), row.request_id);
        return;
      }
      if (this.cliOnly) return;
      do {
        const page = await this.desktop.invoke('list_threads', {
          mode: 'history', hostId: 'local', source: 'codex', limit: 50,
          ...(cursor ? { cursor } : {}),
        });
        for (const thread of page.threads || []) {
          if (thread.kind !== 'codex' || thread.projectId !== row.project_id) continue;
          let historyCursor;
          const seenHistory = new Set();
          do {
            const history = await this.desktop.invoke('read_thread', {
              hostId: 'local', threadId: thread.id, turnLimit: 5,
              includeOutputs: true, maxOutputCharsPerItem: 20000,
              ...(historyCursor ? { cursor: historyCursor } : {}),
            });
            const found = (history.turns || []).some(turn => (turn.items || []).some(item =>
              item.type === 'functionCallOutput' && item.namespace === 'codex_app' && item.name === 'create_thread'
              && (typeof item.output === 'string' ? item.output : item.output?.text || '').includes(marker)));
            if (found) { matches.add(thread.id); break; }
            historyCursor = history.page?.hasMore ? history.page.nextCursor : null;
            if (seenHistory.has(historyCursor)) break;
            seenHistory.add(historyCursor);
          } while (historyCursor);
        }
        cursor = page.nextCursor;
        if (seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
      } while (cursor);
      if (matches.size !== 1) {
        if (matches.size > 1) this.db.prepare('UPDATE creations SET error=?,updated_at=? WHERE request_id=?')
          .run('发现多个包含同一创建标识的会话，需要核对', now(), row.request_id);
        return;
      }
      const sessionId = [...matches][0];
      this.db.prepare("UPDATE creations SET state='created',session_id=?,error=NULL,updated_at=? WHERE request_id=? AND session_id IS NULL")
        .run(sessionId, now(), row.request_id);
      if (row.requested_title) await this.desktop.invoke('set_thread_title', { threadId: sessionId, title: row.requested_title }, `${row.request_id}-title`);
    } catch (error) {
      this.db.prepare('UPDATE creations SET error=?,updated_at=? WHERE request_id=?')
        .run(`原生创建结果核对未完成：${error.message}`.slice(0, 500), now(), row.request_id);
    }
  }

  async createSession({ project_id, prompt = defaultPrompt, title, idempotency_key } = {}) {
    if (typeof idempotency_key !== 'string' || !idempotency_key.trim() || idempotency_key.length > 128) fail(400, 'A stable idempotency_key is required');
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 24000) fail(400, 'Invalid initial prompt');
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 120)) fail(400, 'Invalid session title');
    const hash = createHash('sha256').update(JSON.stringify({ project_id, prompt, title: title || null })).digest('hex');
    const previous = this.db.prepare('SELECT * FROM creations WHERE idempotency_key=?').get(idempotency_key);
    if (previous) {
      if (previous.content_hash !== hash) fail(409, 'Idempotency conflict');
      return this.reconcileCreation(previous.request_id);
    }
    const project = await this.project(project_id);
    const requestId = randomUUID();
    const creationPrompt = `[FoxHub creation_id=${requestId}]\n\n${prompt}`;
    this.db.prepare(`INSERT OR IGNORE INTO creations
      (request_id,idempotency_key,content_hash,project_id,state,session_id,workspace,error,created_at,updated_at,creation_prompt,requested_title,owner_id,owner_expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(requestId, idempotency_key, hash, project.project_id, 'creating', null, project.path, null, now(), now(), creationPrompt, title || null, this.ownerId, Date.now() + 60000);
    const row = this.db.prepare('SELECT * FROM creations WHERE idempotency_key=?').get(idempotency_key);
    if (row.content_hash !== hash) fail(409, 'Idempotency conflict');
    if (row.request_id === requestId) void this.performCreation(row, project, { prompt: creationPrompt, title });
    return this.public(row);
  }

  async performCreation(row, project, { prompt, title }) {
    try {
      const local = await this.projectSession.create(project, {
        prompt, title, requestId: row.request_id, cliOnly: this.cliOnly,
        remember: threadId => this.db.prepare('UPDATE creations SET pending_thread_id=?,updated_at=? WHERE request_id=?')
          .run(threadId, now(), row.request_id),
      });
      if (local) {
        this.db.prepare("UPDATE creations SET state='created',session_id=?,error=?,updated_at=? WHERE request_id=?")
          .run(local.threadId, local.warning, now(), row.request_id);
        return;
      }
      if (this.cliOnly) {
        throw Object.assign(Error('无法确认 Codex 项目目录或权限，请检查项目信任设置并重新选择项目'), { beforeSend: true });
      }
      const result = await this.desktop.invoke('create_thread', {
        target: { type: 'project', projectId: project.project_id, environment: { type: 'local' } },
        prompt,
        ...(title ? { title } : {}),
      }, row.request_id);
      if (!result.threadId) throw new Error('Unknown creation outcome: desktop receipt has no thread ID');
      this.db.prepare("UPDATE creations SET state='created',session_id=?,error=NULL,updated_at=? WHERE request_id=?")
        .run(result.threadId, now(), row.request_id);
      if (title) {
        try {
          await this.desktop.invoke('set_thread_title', { threadId: result.threadId, title }, `${row.request_id}-title`);
        } catch (error) {
          this.db.prepare('UPDATE creations SET error=?,updated_at=? WHERE request_id=?')
            .run(`会话已创建，名称设置未完成：${error.message}`.slice(0, 500), now(), row.request_id);
        }
      }
    } catch (error) {
      this.db.prepare('UPDATE creations SET state=?,error=?,updated_at=? WHERE request_id=? AND session_id IS NULL')
        .run(error.beforeSend || error.nativeRejected ? 'failed' : 'unknown', error.message.slice(0, 500), now(), row.request_id);
    }
  }
}

let catalog;
function current() {
  const state = STATE;
  return catalog ||= new CodexCatalog({ state });
}
export const listProjects = () => current().listProjects();
export const listSessions = input => current().listSessions(input);
export const createSession = input => current().createSession(input);
export const getCreation = requestId => current().reconcileCreation(requestId);
export const lookupCreation = idempotencyKey => current().lookupCreation(idempotencyKey);
