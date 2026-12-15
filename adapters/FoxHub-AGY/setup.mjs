#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Local setup & health check helper for FoxHub-AGY (never stores or prints secret tokens).
import {
  existsSync,
  statSync,
  readFileSync,
  writeFileSync,
  openSync,
  fsyncSync,
  closeSync,
  renameSync,
  unlinkSync,
  accessSync,
  constants,
} from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { READ_RULE } from './lib/read-rule.mjs';
import {
  ROOT,
  parseArgs,
  parseBool,
  formatJsonParseError,
  loadLocalConfig,
  resolveConfig,
  tokenPathFor,
  hasToken,
  apiRequest,
} from './lib/config.mjs';

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function readExistingMcpConfig(mcpFile) {
  if (!existsSync(mcpFile)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(mcpFile, 'utf8'));
  } catch (err) {
    throw new Error(formatJsonParseError('mcp_config.json', err));
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Invalid mcp_config.json: expected a JSON object.');
  }
  if (parsed.mcpServers !== undefined && !isPlainObject(parsed.mcpServers)) {
    throw new Error('Invalid mcp_config.json: "mcpServers" must be a JSON object.');
  }
  const existingFoxhub = parsed.mcpServers?.foxhub;
  if (existingFoxhub !== undefined) {
    if (
      !isPlainObject(existingFoxhub) ||
      existingFoxhub.command !== 'node' ||
      !Array.isArray(existingFoxhub.args) ||
      typeof existingFoxhub.args[0] !== 'string' ||
      !existingFoxhub.args[0].trim()
    ) {
      throw new Error('Invalid mcp_config.json: unrecognized "mcpServers.foxhub" entry; inspect or remove it manually before running init.');
    }
  }
  return parsed;
}

function isRegularFile(p) {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveFoxHubAgentJs(explicitFlag, existingMcp) {
  if (explicitFlag !== undefined) {
    if (explicitFlag === true || typeof explicitFlag !== 'string' || !explicitFlag.trim()) {
      throw new Error('Invalid --foxhub-agent value: provide a file path to FoxHub agent.mjs');
    }
    const target = resolve(explicitFlag);
    if (!isRegularFile(target)) {
      throw new Error(`FoxHub agent entry not found or not a file: ${target}`);
    }
    return target;
  }

  const prevEntry = existingMcp?.mcpServers?.foxhub?.args?.[0];
  if (prevEntry) {
    const resolvedPrev = resolve(ROOT, prevEntry);
    if (!isRegularFile(resolvedPrev)) {
      throw new Error(
        `Existing mcp_config.json references missing FoxHub agent entry (${prevEntry}). Pass --foxhub-agent=<path> to repair it.`
      );
    }
    return resolvedPrev;
  }

  const candidates = [
    resolve(ROOT, '../FoxHub/agent.mjs'),
    resolve(ROOT, '../FoxHub/hub/agent.mjs'),
    resolve(ROOT, '../foxhub/agent.mjs'),
    resolve(ROOT, '../foxhub/hub/agent.mjs'),
  ];
  return candidates.find(isRegularFile) || null;
}

function checkTokenEnvConflict(existingMcp, prevLocal, targetOrigin, targetSlot) {
  const prevEnv = existingMcp?.mcpServers?.foxhub?.env;
  if (!isPlainObject(prevEnv) || !Object.hasOwn(prevEnv, 'FOXHUB_TOKEN')) return;
  if (String(prevEnv.FOXHUB_TOKEN ?? '').trim() === '') return;

  const prevUrl = prevEnv.FOXHUB_URL || prevLocal.url;
  const prevSlot = prevEnv.FOXHUB_SLOT || prevLocal.slot;
  if (prevUrl !== targetOrigin || prevSlot !== targetSlot) {
    throw new Error(
      'Existing mcp_config.json sets FOXHUB_TOKEN under mcpServers.foxhub.env, which overrides FOXHUB_URL/FOXHUB_SLOT. ' +
      'Remove or update FOXHUB_TOKEN in mcp_config.json before changing the url or slot.'
    );
  }
}

export function writeFilesAtomically(entries, { writeImpl } = {}) {
  const doWrite = writeImpl || ((fd, content) => writeFileSync(fd, content, 'utf8'));
  const backups = [];
  const createdTemps = [];
  const staged = [];
  try {
    for (const entry of entries) {
      const { file, content, mode = 0o600 } = entry;
      const existed = existsSync(file);
      const prevBytes = existed ? readFileSync(file) : null;
      const tmp = resolve(dirname(file), `.${basename(file)}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
      let fd;
      try {
        fd = openSync(tmp, 'wx', mode);
        createdTemps.push(tmp);
        doWrite(fd, content, { file, tmp, index: staged.length });
        fsyncSync(fd);
      } finally {
        if (fd !== undefined) {
          try { closeSync(fd); } catch { /* ignore */ }
        }
      }
      staged.push({ file, tmp, existed, prevBytes, mode });
    }
    for (const item of staged) {
      if (item.existed) accessSync(item.file, constants.W_OK);
      renameSync(item.tmp, item.file);
      backups.push(item);
    }
  } catch (err) {
    for (const done of backups.reverse()) {
      try {
        if (done.existed) writeFileSync(done.file, done.prevBytes, { mode: done.mode });
        else unlinkSync(done.file);
      } catch { /* best-effort rollback */ }
    }
    throw err;
  } finally {
    for (const tmp of createdTemps) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch { /* ignore */ }
    }
  }
}

async function main(cmd, positional, flags) {
  if (cmd === 'init') {
    if (positional.length > 0) {
      throw new Error(`Unexpected arguments (${positional.join(' ')}). Use --force=true|false instead of space-separated values.`);
    }
    const force = parseBool(flags.force, false);
    const prev = loadLocalConfig(ROOT);
    const slot = flags.slot || (!force && prev.slot) || `agy-${randomUUID().slice(0, 8)}`;
    const cfg = resolveConfig({ url: flags.url || prev.url, slot }, ROOT);

    const mcpFile = resolve(ROOT, 'mcp_config.json');
    const existingMcp = readExistingMcpConfig(mcpFile);
    const foxhubAgent = resolveFoxHubAgentJs(flags['foxhub-agent'], existingMcp);

    checkTokenEnvConflict(existingMcp, prev, cfg.base.origin, cfg.slot);

    const filesToWrite = [
      {
        file: resolve(ROOT, 'local-config.json'),
        content: JSON.stringify({ url: cfg.base.origin, slot: cfg.slot }, null, 2) + '\n',
        mode: 0o600,
      },
    ];

    let mcpWritten = null;
    if (foxhubAgent) {
      const prevServers = existingMcp?.mcpServers ? { ...existingMcp.mcpServers } : {};
      const prevFoxhub = prevServers.foxhub ? { ...prevServers.foxhub } : {};
      const prevEnv = isPlainObject(prevFoxhub.env) ? { ...prevFoxhub.env } : {};
      const nextMcpConfig = {
        ...(existingMcp || {}),
        mcpServers: {
          ...prevServers,
          foxhub: {
            ...prevFoxhub,
            command: 'node',
            args: [foxhubAgent.replaceAll('\\', '/'), 'mcp'],
            env: {
              ...prevEnv,
              FOXHUB_URL: cfg.base.origin,
              FOXHUB_SLOT: cfg.slot,
            },
          },
        },
      };
      filesToWrite.push({
        file: mcpFile,
        content: JSON.stringify(nextMcpConfig, null, 2) + '\n',
        mode: 0o600,
      });
      mcpWritten = mcpFile;
    }

    writeFilesAtomically(filesToWrite);

    const cliPath = resolve(ROOT, 'bin/foxhub-agy.mjs').replaceAll('\\', '/');
    console.log(JSON.stringify({
      initialized: true,
      read_rule: READ_RULE,
      local_config: resolve(ROOT, 'local-config.json'),
      url: cfg.base.origin,
      slot: cfg.slot,
      mcp_config: mcpWritten || 'not generated (pass --foxhub-agent=<path/to/FoxHub/agent.mjs> if needed)',
      next_steps: [
        'Load this plugin in Antigravity to enable its persistent FoxHub inbox hooks.',
        `Register your card: node "${cliPath}" register --name="Antigravity"`,
        'Invite the registered card into a group from FoxHub panel',
      ],
    }, null, 2));
    return;
  }

  if (cmd === 'check' || cmd === 'status') {
    if (positional.length > 0) {
      throw new Error(`Unexpected arguments (${positional.join(' ')})`);
    }
    const cfg = resolveConfig({ url: flags.url, slot: flags.slot }, ROOT);
    const out = {
      url: cfg.base.origin,
      slot: cfg.slot,
      credential_file: tokenPathFor(cfg),
      token_configured: hasToken(cfg),
      health: null,
      card: null,
      groups_count: 0,
      read_rule: READ_RULE,
    };
    try {
      out.health = await apiRequest(cfg, '/health', { auth: false, timeoutMs: 3000 });
    } catch (err) {
      out.health = { error: err.message };
    }
    if (out.token_configured && !out.health?.error) {
      try {
        const me = await apiRequest(cfg, '/v1/agent/me', { timeoutMs: 3000 });
        out.card = me.card || null;
        out.groups_count = Array.isArray(me.groups) ? me.groups.length : 0;
        out.directories = me.directories;
        out.read_rule = me.read_rule ?? READ_RULE;
      } catch (err) {
        out.card_error = err.message;
      }
    }
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Use: init|check|status`);
}

const isDirectRun = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isDirectRun) {
  const [cmd = 'check', ...rest] = process.argv.slice(2);
  const { positional, flags } = parseArgs(rest);
  main(cmd, positional, flags).catch(err => {
    console.error(err.message);
    process.exit(1);
  });
}
