// SPDX-License-Identifier: AGPL-3.0-only
// Runs the reference contract cases twice: against the reference model, as their author wrote
// them, and against the real hub through real-hub.mjs. The case file is read and its one import is
// redirected; the file itself is not changed.
// usage: node tests/contract/run-reference.mjs [path-to-tests.mjs]
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const cases = resolve(process.argv[2] ?? join(root, 'adapters/FoxHub-ClaudeCode/contract/tests.mjs'));
const source = readFileSync(cases, 'utf8');
if (!source.includes("from './model.mjs'")) throw Error('the case file no longer imports ./model.mjs');
const dir = mkdtempSync(join(tmpdir(), 'foxhub-reference-'));
const redirected = join(dir, 'cases.mjs');
writeFileSync(redirected, source.replace("from './model.mjs'", `from '${pathToFileURL(join(import.meta.dirname, 'real-hub.mjs')).href}'`));

const run = file => spawnSync(process.execPath, [file], { encoding: 'utf8', timeout: 600000 }).stdout ?? '';
// The harness writes "ok" with three spaces after it and "FAIL" with one, so names are trimmed.
const results = output => new Map([...output.matchAll(/^(ok|FAIL) (.*)$/gm)].map(m => [m[2].trim(), m[1] === 'ok']));
const referenceOutput = run(cases);
const realOutput = run(redirected);
const reference = results(referenceOutput), real = results(realOutput);

let same = true;
for (const [name, ok] of reference) {
  const verdict = real.get(name);
  const mark = verdict === undefined ? '—' : verdict ? 'ok' : 'FAIL';
  if (mark !== (ok ? 'ok' : 'FAIL')) same = false;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${mark.padEnd(4)}  ${name}`);
}
for (const [, name, why] of realOutput.matchAll(/^FAIL (.*)\n((?:     .*(?:\n|$))+)/gm)) console.log(`\nreal hub: ${name}\n${why.trimEnd()}`);
console.log(`\nreference ${[...reference.values()].filter(Boolean).length}/${reference.size}, real hub ${[...real.values()].filter(Boolean).length}/${real.size}`);
rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
process.exit(same && [...real.values()].every(Boolean) ? 0 : 1);
