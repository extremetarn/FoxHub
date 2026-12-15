// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const role of ['codex', 'zcode']) {
  test(`native ${role} advertises only hub_status and hub_read as read-only`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'foxhub-native-mcp-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'connection.json'), JSON.stringify({ url: 'http://127.0.0.1:0', tokens: {} }));
    const result = spawnSync(process.execPath, [join(import.meta.dirname, '..', 'mcp.mjs'), role], {
      env: { ...process.env, FOXHUB_STATE: dir }, windowsHide: true, encoding: 'utf8', timeout: 10000,
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    });
    assert.equal(result.status, 0, result.stderr);
    const { tools } = JSON.parse(result.stdout).result;
    assert.deepEqual(tools.filter(t => t.annotations?.readOnlyHint === true).map(t => t.name).sort(),
      ['hub_read', 'hub_status']);
    for (const tool of tools) {
      if (!['hub_read', 'hub_status'].includes(tool.name)) assert.equal(tool.annotations, undefined, tool.name);
    }
  });
}
