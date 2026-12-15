// SPDX-License-Identifier: AGPL-3.0-only
// Mutation check for the contract tests: break one hub rule at a time in a scratch copy of the
// sources and see whether the cases go red. The checkout itself is not touched. A rule that no
// case catches is a rule the cases only seem to cover.
//
// Run: node tests/contract-mutations.mjs [path-to-checkout] [path-to-reference-cases] [name-filter]
// Each mutation runs tests/adapter-contract.test.mjs, and the reference cases through
// tests/contract/run-reference.mjs when their file is given. A name filter (a regular expression,
// such as "H4|H16") runs only the mutations it matches. An anchor that no longer matches
// exactly once is reported as broken: update it when the code it points at moves.
// A mutation is one find-and-replace, or a list of them where a rule is kept by two guards at once:
// taking away one of a pair of redundant guards changes nothing a case could see. While a run is
// going, the four sources it copies must not change; each run works in its own scratch directory.
import { cpSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const origin = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));
const cases = process.argv[3];
const work = mkdtempSync(join(tmpdir(), 'foxhub-mutation-'));
const src = join(work, 'src');
const copy = rel => {
  const to = join(src, rel);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(join(origin, rel), to, { recursive: true });
};
for (const name of readdirSync(origin).filter(n => n.endsWith('.mjs'))) copy(name);
for (const name of ['LICENSE', 'panel', 'tests/fixture.mjs', 'tests/adapter-contract.test.mjs',
  'tests/contract/call.mjs', 'tests/contract/real-hub.mjs', 'tests/contract/run-reference.mjs',
  'zcode-extension/extension/main.mjs']) copy(name);

const SERVER = 'server.mjs', EXT = 'zcode-extension/extension/main.mjs', HANDOFF = 'handoff.mjs', CARDS = 'cards.mjs';
const PREDICATE = "OR (d.state = 'failed' AND d.updated_at >= ? AND ${EXT_RETRYABLE})";
const SETTLE_RETRY = "AND state='rejected' AND retry_at IS NOT NULL AND retry_at<=?";
const SETTLE_LEASE = "state='unknown', error=COALESCE(error,'')||'hand-off-lease-expired'";
const LATE = "if (row.state !== 'handed' || row.attempt !== body.attempt) return { recorded: false, attempt: body.attempt, state: row.state };";
// What ready() hands over. The row's state and the message's record of acknowledgement each keep
// an acknowledged delivery out on their own, so "it is handed out" has to take away both.
const CANDIDATES = "AND d.state IN ('waiting','inbox') AND g.archived=0";
const alsoOffers = state => [CANDIDATES, CANDIDATES.replace("'inbox')", `'inbox','${state}')`)];
const NO_ACKED_RECORD = [
  "        AND instr(','||m.acked_by||',',','||?||',')=0 ORDER BY m.seq LIMIT ?`).all(id, binding.scope, id, HAND_OFF_BATCH + 1);",
  "      ORDER BY m.seq LIMIT ?`).all(id, binding.scope, HAND_OFF_BATCH + 1);"];
const mutations = [
  // The extension queue.
  ['M1 unknown is offered again (R3)', SERVER, PREDICATE, PREDICATE + "\n       OR d.state='unknown'"],
  ['M2 receipts ignore the attempt token (R4)', SERVER,
    "const own = body.attempt ? ' AND attempt=?' : '', ownArgs = body.attempt ? [body.attempt] : [];",
    "const own = '', ownArgs = [];"],
  ['M3 preflight accepts a stale attempt', SERVER,
    "if (body.attempt !== undefined && liveRows.some(r => r.attempt !== body.attempt)) return { ok: false, reason: 'stale-attempt' };", ''],
  ['M4 an acknowledged message is still offered (R10)', SERVER,
    "if (String(row.acked_by || '').split(',').includes('zcode')) {", 'if (false) {'],
  ['M5 unknown is recorded as sent (R1)', SERVER,
    "if (body.admission === 'accepted') {", "if (body.admission === 'accepted' || body.admission === 'unknown') {"],
  ['M6 every failure is retryable (R5)', SERVER,
    "const EXT_RETRYABLE = `(d.error LIKE 'DEFER:%' OR", "const EXT_RETRYABLE = `(d.error LIKE '%' OR"],
  ['M7 accepted behind a running turn is not sent (R11)', SERVER,
    "if (body.admission === 'accepted') {", "if (body.admission === 'accepted' && body.delivery !== 'queued') {"],
  ['M8 busy receipts are dropped', SERVER,
    "} else if (body.stage === 'busy') {", "} else if (body.stage === 'busy-never') {"],
  ['M9 an accepted input can never be taken back', SERVER,
    "if (/inputDiscardedOnRestart|interrupted|failed/i.test(text)) {", "if (/never-matches-xyz/i.test(text)) {"],
  ['M10 a failed status probe reads as idle', EXT,
    "return { busy: true, status: 'read-failed' };", "return { busy: false, status: 'read-failed' };"],
  ['M11 the wording of a thrown error decides the verdict (R12)', EXT,
    "await post('/v1/extension/result', receipt({ stage: 'admission', ok: false, admission: 'unknown', delivery: 'unknown', reason }), true);",
    "await post('/v1/extension/result', receipt({ stage: 'admission', ok: false, admission: /not admitted/i.test(String(error?.message)) ? 'rejected' : 'unknown', delivery: 'none', reason }), true);"],
  ['M12 a claim carries no attempt token', SERVER, "attempt=?, batch_id=?, updated_at=?", "attempt=NULL, batch_id=?, updated_at=?"],
  ['M13 sent rows are offered again (R9)', SERVER, PREDICATE, PREDICATE + "\n       OR d.state='sent'"],
  // The adapter hand-off.
  ['H1 a retry that has come due never gets its next attempt (R2, R4)', HANDOFF, SETTLE_RETRY, SETTLE_RETRY + ' AND 0'],
  ['H2 an unreported hand-off is offered again', HANDOFF, SETTLE_LEASE, "state='waiting', error=NULL"],
  ['H3 a busy target is handed to anyway (R8)', HANDOFF,
    "if (declared(card, 'read_state') && (status === 'busy' || status === 'unknown'", "if (false && (status === 'busy' || status === 'unknown'"],
  ['H4 an acknowledged message is handed out', HANDOFF, ...NO_ACKED_RECORD],
  ['H5 a receipt with a stale attempt is honored (R4)', HANDOFF, LATE, LATE.replace(' || row.attempt !== body.attempt', '')],
  ['H6 accepted is recorded as unknown (R1)', HANDOFF,
    `db.prepare("UPDATE deliveries SET state='sent', error=NULL, rej_attempts=0, retry_at=NULL, updated_at=? WHERE rowid=?").run(t, row.rowid);`,
    `db.prepare("UPDATE deliveries SET state='unknown', error=NULL, rej_attempts=0, retry_at=NULL, updated_at=? WHERE rowid=?").run(t, row.rowid);`],
  ['H7 a rejection without proof is retried (R1)', HANDOFF,
    "} else if (body.admission === 'rejected' && body.in_flight === false) {", "} else if (body.admission === 'rejected') {"],
  ['H8 a failed send is recorded as rejected (R5)', HANDOFF,
    `db.prepare("UPDATE deliveries SET state='failed', error=?, retry_at=NULL, attempt=NULL, updated_at=? WHERE rowid=?")`,
    `db.prepare("UPDATE deliveries SET state='rejected', error=?, retry_at=NULL, attempt=NULL, updated_at=? WHERE rowid=?")`],
  ['H9 a rejection is never retried (R2)', HANDOFF, 'rejectRetryAt(attempts, first, at)', 'null'],
  ['H10 an adapter may report unobservable (R6, R7)', HANDOFF, [
    ["if (body.state === 'unobservable') fail(400,", "if (false) fail(400,"],
    ["const INSPECTION = ['terminal', 'running', 'inspection_error'];", "const INSPECTION = ['terminal', 'running', 'inspection_error', 'unobservable'];"]]],
  ['H11 with no report the hub claims to be watching (R6)', HANDOFF,
    "return { state: row.inspection ?? 'unobservable', attempt: row.attempt ?? undefined };", "return { state: row.inspection ?? 'running', attempt: row.attempt ?? undefined };"],
  ['H12 an inspection error is recorded as running (R7)', HANDOFF,
    "db.prepare('UPDATE deliveries SET inspection=?, updated_at=? WHERE rowid=?').run(body.state, time(), row.rowid);",
    "db.prepare('UPDATE deliveries SET inspection=?, updated_at=? WHERE rowid=?').run(body.state === 'inspection_error' ? 'running' : body.state, time(), row.rowid);"],
  ['H13 a card without send takes hand-offs', HANDOFF,
    "if (!declared(card, 'send')) fail(409, '该身份卡未声明 send 能力，无法交接');", "if (false) fail(409, '该身份卡未声明 send 能力，无法交接');"],
  ['H14 an acknowledgement does not clear the delivery (R10)', CARDS,
    `      db.prepare("UPDATE deliveries SET state='acknowledged',updated_at=? WHERE message_seq=? AND role=?").run(time(),b.seq,id);`, ''],
  ['H15 waiting messages are handed over by a plain read', CARDS,
    ".filter(row=>!takesHandOffs||!['waiting','inbox'].includes(row.delivery_state));", '.filter(()=>true);'],
  ['H16 an acknowledged delivery is handed out (R10)', HANDOFF, [[...alsoOffers('acknowledged')], NO_ACKED_RECORD]],
  ['H17 a rejection is retried at once (R2)', HANDOFF, 'rejectRetryAt(attempts, first, at)', 'new Date(at).toISOString()'],
  ['H18 an unknown delivery is handed out again (R3)', HANDOFF, ...alsoOffers('unknown')],
  ['H19 a late inspection is recorded (R4)', HANDOFF,
    "if (row.attempt && body.attempt !== undefined && row.attempt !== body.attempt) return { recorded: false,", "if (false) return { recorded: false,"],
  ['H20 a failed delivery is handed out again (R5)', HANDOFF, ...alsoOffers('failed')],
  ['H21 a receipt without in_flight is accepted', HANDOFF,
    "if (body.admission !== 'failed' && ![true, false, 'unknown'].includes(body.in_flight)) fail(400,", "if (false) fail(400,"],
];

const suites = [
  ['contract', ['--test', 'tests/adapter-contract.test.mjs']],
  ...(cases ? [['reference', ['tests/contract/run-reference.mjs', cases]]] : []),
];
// Which cases went red. The contract suite reports its own failures; the reference runner prints
// a table whose second column is the real hub's verdict.
const caughtBy = (suite, out, status) => {
  if (suite === 'contract') {
    const failed = Number(/(?:ℹ|#)\s?fail (\d+)/.exec(out)?.[1] ?? NaN);
    return failed > 0 ? [...new Set([...out.matchAll(/✖ (contract §[^()\n]+?) \(\d/g)].map(m => m[1].trim()))] : [];
  }
  return status ? [...out.matchAll(/^ok\s+FAIL\s+(.*)$/gm)].map(m => m[1].trim()) : [];
};

const lines = [];
const only = process.argv[4] ? new RegExp(process.argv[4], 'i') : null;
const selected = mutations.filter(([name]) => !only || only.test(name));
let uncaught = 0, broken = 0;
for (const [name, file, find, replace] of selected) {
  for (const rel of [SERVER, EXT, HANDOFF, CARDS]) copy(rel);
  const path = join(src, file);
  let text = readFileSync(path, 'utf8');
  const edits = Array.isArray(find) ? find : [[find, replace]];
  const counts = edits.map(([from]) => text.split(from).length - 1);
  if (counts.some(count => count !== 1)) {
    broken++;
    lines.push(`?? ${name}: anchor found ${counts.join(' / ')} time(s) in ${file} (expected 1 each)`);
    continue;
  }
  for (const [from, to] of edits) text = text.replace(from, () => to);
  writeFileSync(path, text);
  const caught = [];
  for (const [suite, args] of suites) {
    const run = spawnSync(process.execPath, args, { cwd: src, encoding: 'utf8', timeout: 300000 });
    const names = caughtBy(suite, (run.stdout || '') + (run.stderr || ''), run.status);
    if (names.length) caught.push(`${suite} x${names.length}`);
    if (suite === 'contract' && !(Number(/(?:ℹ|#)\s?pass (\d+)/.exec(run.stdout ?? '')?.[1] ?? NaN) > 0) && !names.length) caught.push('contract did not run');
  }
  if (!caught.length) { uncaught++; lines.push(`NOT CAUGHT  ${name}`); }
  else lines.push(`caught       ${name}\n              by ${caught.join(', ')}`);
}
lines.push(`\n${selected.length - uncaught - broken}/${selected.length} caught, ${uncaught} not caught, ${broken} broken anchors`);
console.log(lines.join('\n'));
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
process.exit(uncaught + broken ? 1 : 0);
