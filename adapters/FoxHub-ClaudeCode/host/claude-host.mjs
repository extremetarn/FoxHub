// SPDX-License-Identifier: AGPL-3.0-only
// Claude Code as a FoxHub delivery host.
//
// Implements the host object that adapters/FoxHub-ClaudeCode/contract/model.mjs expects, so the
// same contract cases can run against a fake `claude` binary instead of a live session.
//
// What it can and cannot observe:
//   - `claude -p --resume <id> "<prompt>"` is a process: its exit code and JSON result are proof
//     that this delivery ran, so inspect_delivery answers terminal.
//   - the asyncRewake watcher cannot see the turn it wakes, so it declares no inspect capability
//     for that path and the hub answers unobservable itself (R6). The adapter must never report
//     "unobservable" — that is the hub's word, not the host's (R7).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export const CAPABILITIES = {
  send: { tri_state: true, in_flight_field: true, paths: ['resume'] },
  read_state: true,
  // A map, not a boolean: observability is per delivery path, which is the whole point.
  inspect_delivery: { resume: true, hook: false },
  sessions: { list: true, create: true },
  // A hook signal has no evidence of a Desktop turn. Do not advertise an
  // externally callable wake method based on the watcher exit code.
  wake: false,
};

const WAIT_FOR = {
  'permission prompt': 'permission',
  'input needed': 'input',
  'sandbox request': 'sandbox',
  'dialog open': 'dialog',
};

// Anything else means "a human is in the way". Blocking a wake is the safe default.
const waitingForOf = raw => WAIT_FOR[raw] ?? 'dialog';

// On Windows `claude` is an npm .cmd shim, which CreateProcess cannot start. Rather than turning
// on a shell (which would re-parse prompts), resolve the shim to the JS entry and run it with node.
let resolved = null;
export function resolveClaude() {
  if (resolved) return resolved;
  if (process.platform !== 'win32') return (resolved = { command: 'claude', prefix: [] });
  try {
    const out = spawnSync('where', ['claude'], { encoding: 'utf8', windowsHide: true });
    const lines = String(out.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const exe = lines.find(p => /\.exe$/i.test(p));
    if (exe) return (resolved = { command: exe, prefix: [] });
    const cmd = lines.find(p => /claude\.cmd$/i.test(p));
    if (cmd) {
      const pkg = resolve(cmd, '..', 'node_modules', '@anthropic-ai', 'claude-code');
      // The npm package ships a real .exe; prefer it, then the wrapper script via node.
      const exe = resolve(pkg, 'bin', 'claude.exe');
      if (existsSync(exe)) return (resolved = { command: exe, prefix: [] });
      const wrapper = resolve(pkg, 'cli-wrapper.cjs');
      if (existsSync(wrapper)) return (resolved = { command: process.execPath, prefix: [wrapper] });
    }
  } catch { /* fall through */ }
  return (resolved = { command: 'claude', prefix: [] });
}

// Default runner: one `claude` invocation, captured. Never a shell, so prompts cannot be reinterpreted.
export function runClaude(args, { cwd, env = process.env, timeoutMs = 180000, input } = {}) {
  const { command, prefix } = resolveClaude();
  return new Promise(resolvePromise => {
    let child;
    try {
      child = spawn(command, [...prefix, ...args], { cwd, env, windowsHide: true, stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    } catch (error) {
      return resolvePromise({ status: null, stdout: '', stderr: '', error });
    }
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* already gone */ } }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    child.on('error', error => { clearTimeout(timer); resolvePromise({ status: null, stdout, stderr, error }); });
    child.on('close', status => { clearTimeout(timer); resolvePromise({ status, stdout, stderr }); });
    if (input) { child.stdin.on('error', () => {}); child.stdin.end(input); }
  });
}

const NOT_FOUND = /no conversation found|session not found|cannot find session/i;

export function createClaudeHost({ run = runClaude, cwd = process.cwd(), env = process.env, timeoutMs } = {}) {
  const invoke = (args, extra = {}) => run(args, { cwd, env, timeoutMs, ...extra });

  async function agentsJson() {
    const out = await invoke(['agents', '--json', '--all']);
    if (out.status !== 0) throw Object.assign(Error('agents --json failed'), { code: 'read_state_failed' });
    try { return JSON.parse(out.stdout); } catch { throw Object.assign(Error('agents --json not JSON'), { code: 'read_state_failed' }); }
  }

  return {
    capabilities: CAPABILITIES,

    // R8's input: idle, busy, or waiting for something specific.
    async readState(target) {
      const entries = await agentsJson();
      const entry = entries.find(e => e.sessionId === target || e.id === target || e.name === target);
      if (!entry) return { status: 'unknown' };
      if (entry.status === 'busy') return { status: 'busy' };
      if (entry.status === 'waiting') return { status: 'waiting', waitingFor: waitingForOf(entry.waitingFor) };
      if (entry.status === 'idle') return { status: 'idle' };
      return { status: 'unknown' };
    },

    // mode 'resume' delivers one turn into a session and can prove it.
    // mode 'hook' is delivered by the watcher, which exits and hands control back to the session.
    async send({ sessionId, prompt, attempt, mode = 'resume' }) {
      if (mode === 'hook') {
        return { admission: 'rejected', in_flight: false, attempt, reason: 'hook-mode-is-delivered-by-the-watcher' };
      }
      if (!sessionId) return { admission: 'rejected', in_flight: false, attempt, reason: 'no-session' };
      // The prompt goes on stdin: prompts can be long, and keeping them out of argv avoids both
      // the Windows command-line limit and any chance of a shell re-reading them.
      const out = await invoke(['-p', '--resume', sessionId, '--output-format', 'json'], { input: prompt });
      if (out.error) {
        // The binary is missing: nothing was handed over, so this is a retryable "not ready".
        return { admission: 'rejected', in_flight: false, attempt, reason: 'claude-not-runnable' };
      }
      if (out.status === 0) return { admission: 'accepted', in_flight: true, attempt, result: safeJson(out.stdout) };
      if (NOT_FOUND.test(out.stderr)) return { admission: 'failed', reason: 'target-gone', attempt };
      // Ran, but we cannot tell what it did with the turn. Ambiguous by construction (R1, R12).
      return { admission: 'unknown', attempt, reason: 'resume-failed' };
    },

    // Only asked when the hub sees a capability for this path.
    async inspectDelivery({ mode = 'resume', result } = {}) {
      if (mode !== 'resume') return null;          // the hub owns unobservable; never report it here
      if (result && typeof result === 'object') return { state: 'terminal' };
      return { state: 'running' };
    },

    async listSessions({ dir } = {}) {
      const entries = await agentsJson();
      const list = entries
        .filter(e => !dir || String(e.cwd || '').toLowerCase() === String(dir).toLowerCase())
        .map(e => ({
          sessionId: e.sessionId ?? null,
          shortId: e.id ?? null,
          name: e.name ?? null,
          customTitle: e.customTitle ?? null,
          kind: e.kind ?? null,
          startedAt: e.startedAt ?? null,
          state: e.state ?? null,
          status: e.status ?? null,
          waitingFor: e.waitingFor ? waitingForOf(e.waitingFor) : null,
          cwd: e.cwd ?? null,
        }));
      return { sessions: list };
    },

    // `claude --bg` starts a background session and prints its id; that session is wakable later.
    async createSession({ dir, prompt, name }) {
      const args = ['--bg', ...(name ? ['--name', name] : []), prompt];
      const out = await run(args, { cwd: dir || cwd, env, timeoutMs: timeoutMs ?? 30000 });
      if (out.status !== 0) {
        // Only a failure before launch, or an explicit workspace refusal, proves
        // that retrying cannot duplicate a session. Never publish raw stderr.
        const code = ['ENOENT','EACCES','EPERM'].includes(out.error?.code) ? 'claude_unavailable'
          : out.status !== null && /workspace not trusted/i.test(out.stderr + out.stdout)
            ? 'workspace_untrusted' : 'create_unknown';
        throw Object.assign(Error(code), { code });
      }
      // Newer clients can print only a short agent ID. The project queue
      // reconciles this case by its unique --name and exact workspace.
      const ids = new Set(out.stdout.match(/(?<![\w\\/])[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?![\w\\/])/gi));
      if (ids.size !== 1) throw Object.assign(Error('create_no_id'), { code: 'create_no_id' });
      return { sessionId: [...ids][0] };
    },
  };
}

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}
