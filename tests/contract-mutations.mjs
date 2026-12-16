// SPDX-License-Identifier: AGPL-3.0-only
// Mutation check for the contract tests: break one hub rule at a time in a scratch copy of the
// sources and see whether the cases go red. The checkout itself is not touched. A rule that no
// case catches is a rule the cases only seem to cover.
//
// Run: node tests/contract-mutations.mjs [path-to-checkout] [path-to-reference-cases] [name-filter]
// M and H run the contract suite and optionally the supplied reference cases. S and P run the
// signal and panel tests respectively. A name filter (a regular expression,
// such as "H4|H16") runs only the mutations it matches. An anchor that no longer matches
// exactly once is reported as broken: update it when the code it points at moves.
// A mutation is one find-and-replace, or a list of them where a rule is kept by two guards at once:
// taking away one of a pair of redundant guards changes nothing a case could see.
import { cpSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const origin = resolve(process.argv[2] ?? join(import.meta.dirname, '..'));
// Child processes run in the scratch checkout, so resolve the caller's path here.
const cases = process.argv[3] ? resolve(process.argv[3]) : undefined;
const work = mkdtempSync(join(tmpdir(), 'foxhub-mutation-'));
const src = join(work, 'src');
const copy = rel => {
  const to = join(src, rel);
  mkdirSync(dirname(to), { recursive: true });
  cpSync(join(origin, rel), to, { recursive: true });
};
for (const name of readdirSync(origin).filter(n => n.endsWith('.mjs'))) copy(name);
for (const name of ['LICENSE', 'panel', 'tests/fixture.mjs', 'tests/adapter-contract.test.mjs',
  'tests/adapter-panel.test.mjs', 'tests/agent-signal.test.mjs',
  'tests/contract/call.mjs', 'tests/contract/real-hub.mjs', 'tests/contract/run-reference.mjs',
  'zcode-extension/extension/main.mjs']) copy(name);

const SERVER = 'server.mjs', EXT = 'zcode-extension/extension/main.mjs', HANDOFF = 'handoff.mjs', CARDS = 'cards.mjs';
const PANEL = 'panel/app.js';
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
    "const view = { state: row.inspection ?? 'unobservable'", "const view = { state: row.inspection ?? 'running'"],
  ['H12 an inspection error is recorded as running (R7)', HANDOFF,
    "db.prepare('UPDATE deliveries SET inspection=?, updated_at=? WHERE rowid=?').run(body.state, time(), row.rowid);",
    "db.prepare('UPDATE deliveries SET inspection=?, updated_at=? WHERE rowid=?').run(body.state === 'inspection_error' ? 'running' : body.state, time(), row.rowid);"],
  ['H13 a card without send takes hand-offs', HANDOFF,
    "if (!declared(card, 'send')) fail(409, '该身份卡未声明 send 能力，无法交接');", "if (false) fail(409, '该身份卡未声明 send 能力，无法交接');"],
  ['H14 an acknowledgement does not clear the delivery (R10)', CARDS,
    `      db.prepare("UPDATE deliveries SET state='acknowledged',updated_at=? WHERE message_seq=? AND role=?").run(time(),b.seq,id);`, ''],
  ['H15 waiting messages are handed over by a plain read', CARDS,
    "AND (?=0 OR d.state NOT IN ('waiting','inbox'))", 'AND (?=0 OR 1=1)'],
  ['H16 an acknowledged delivery is handed out (R10)', HANDOFF, [[...alsoOffers('acknowledged')], NO_ACKED_RECORD]],
  ['H17 a rejection is retried at once (R2)', HANDOFF, 'rejectRetryAt(attempts, first, at)', 'new Date(at).toISOString()'],
  ['H18 an unknown delivery is handed out again (R3)', HANDOFF, ...alsoOffers('unknown')],
  ['H19 a late inspection is recorded (R4)', HANDOFF,
    "if (body.attempt !== undefined && row.attempt !== body.attempt) return { recorded: false,", "if (false) return { recorded: false,"],
  ['H20 a failed delivery is handed out again (R5)', HANDOFF, ...alsoOffers('failed')],
  ['H21 a receipt without in_flight is accepted', HANDOFF,
    "if (body.admission !== 'failed' && ![true, false, 'unknown'].includes(body.in_flight)) fail(400,", "if (false) fail(400,"],
  // Authenticated declaration and the final check before a host inserts an input.
  ['S1 rotating the key preserves the old client declaration', CARDS,
    'if (token || b.enabled===false) handoffClients.delete(id);', 'if (b.enabled===false) handoffClients.delete(id);'],
  ['S2 a different attempt can pass preflight', HANDOFF, 'row.attempt === attempt &&', ''],
  ['S3 an expired lease can pass preflight', HANDOFF, 'AND d.updated_at>=?', 'AND ? IS NOT NULL'],
  ['S4 revoked send authority can pass preflight', HANDOFF, 'view.current = takesHandoffs(get(id)) &&', 'view.current ='],
  ['S5 deduplication uses the attempt instead of the message id', HANDOFF,
    'message_id: row.message_id, attempt,', 'message_id: attempt, attempt,'],
  // The panel must use the current grant and declaration, even during an edit.
  ['P1 cancelling the switch still saves', PANEL, '&&!confirmHandoff(now))return;', ')confirmHandoff(now);'],
  ['P2 saving ignores a declaration that expired during editing', PANEL, 'const now=latest(c);', 'const now=c;'],
  ['P3 a Hub without declarations silently switches the listener', PANEL,
    '&&now.handoff_recent!==true', '&&now.handoff_recent===false'],
  ['P4 a new card requires a declaration', PANEL, 'custom&&!fresh&&b.capabilities.send', 'custom&&b.capabilities.send'],
  ['P5 an existing grant requires another confirmation', PANEL, '&&!now.capabilities?.send&&', '&&'],
  ['P6 an open sheet shows a stale declaration', PANEL, 'handoffText(latest(c),', 'handoffText(c,'],
  ['P7 saving a listener asks for plugin authorization', PANEL,
    'b.capabilities.send&&!now.capabilities?.send', '!now.capabilities?.send'],
];

const suites = {
  contract: ['--test', '--test-reporter=tap', 'tests/adapter-contract.test.mjs'],
  reference: ['tests/contract/run-reference.mjs', cases],
  panel: ['--test', '--test-reporter=tap', 'tests/adapter-panel.test.mjs'],
  signal: ['--test', '--test-reporter=tap', '--test-name-pattern=^(a protocol announcement|preflight checks)', 'tests/agent-signal.test.mjs'],
};
const forMutation = name => name.startsWith('P') ? ['panel'] : name.startsWith('S') ? ['signal'] :
  cases ? ['contract','reference'] : ['contract'];

// Compare with a clean run. A missing suite, timeout or broken import cannot detect a mutation.
function run(suite) {
  const result = spawnSync(process.execPath, suites[suite], { cwd: src, encoding: 'utf8', timeout: 300000, windowsHide: true });
  const out = result.stdout ?? '';
  let total, failed;
  if (suite === 'reference') {
    const rows = [...out.matchAll(/^ok\s+(ok|FAIL)\s+(.+)$/gm)];
    total = rows.length;
    failed = rows.filter(r => r[1] === 'FAIL').length;
  } else {
    const count = key => Number(new RegExp('^# ' + key + ' (\\d+)$', 'm').exec(out)?.[1]);
    total = count('tests');
    failed = count('fail');
    if (count('cancelled') !== 0 || count('pass') + failed !== total) total = 0;
  }
  if (result.error || !total || result.status !== (failed ? 1 : 0))
    throw Error(suite + ' did not complete: ' + (result.error?.message || result.stderr || out).slice(-600));
  return {total,failed};
}

const only = process.argv[4] ? new RegExp(process.argv[4], 'i') : null;
const selected = mutations.filter(([name]) => !only || only.test(name));
let uncaught = 0, broken = 0;
try {
  if (!selected.length) throw Error('No matching mutations');
  const baseline = new Map();
  for (const suite of new Set(selected.flatMap(([name]) => forMutation(name)))) {
    const {total,failed} = run(suite);
    if (failed) throw Error(suite + ' failed before applying any mutations');
    baseline.set(suite,total);
    console.log('baseline',suite,total,'passed');
  }
  for (const [name, file, find, replace] of selected) {
    const path = join(src, file);
    const original = readFileSync(path, 'utf8');
    let text = original;
    const edits = Array.isArray(find) ? find : [[find, replace]];
    const counts = edits.map(([from]) => text.split(from).length - 1);
    if (counts.some(count => count !== 1)) {
      broken++;
      console.log('??', name, 'anchor occurrences in', file, counts);
      continue;
    }
    for (const [from, to] of edits) text = text.replace(from, () => to);
    writeFileSync(path, text);
    const caught = [];
    for (const suite of forMutation(name)) {
      const {total,failed} = run(suite);
      if (total !== baseline.get(suite)) throw Error(name + ' changed the number of tests in ' + suite);
      if (failed) caught.push(suite + ' x' + failed);
    }
    writeFileSync(path, original);
    if (!caught.length) { uncaught++; console.log('NOT CAUGHT', name); }
    else console.log('caught', name, 'by', caught.join(', '));
  }
  console.log('\n' + (selected.length - uncaught - broken) + '/' + selected.length + ' caught, ' +
    uncaught + ' not caught, ' + broken + ' broken anchors');
  process.exitCode = uncaught + broken ? 1 : 0;
} finally {
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
