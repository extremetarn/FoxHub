// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const script = join(import.meta.dirname, '..', 'codex-unread-hook.mjs');
const session_id = randomUUID();
const event = {hook_event_name:'PostToolUse', session_id, tool_name:'shell'};
const secret = 'private-payload-' + randomUUID();

async function fixture(t) {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, 'foxhub-codex-hook-'));
  const file = join(dir, 'connection.json');
  const token = randomBytes(32).toString('hex');
  const calls = [];
  const reply = {participant:'codex', scope_session:session_id, unread_group:2, unread_latest_seq:40,
    directories:[{group_id:randomUUID(), colleagues:[{name:secret}]}], read_rule:{text:secret}};
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({method:req.method, path:req.url, body, headers:req.headers});
    if (reply.mode === 'hang') return res.write('{');
    if (reply.mode === 'malformed') return res.end('{');
    if (reply.mode === 'redirect') return res.writeHead(302, {Location:'/private'}).end();
    if (reply.mode === 'unauthorized') return res.writeHead(401).end(secret);
    res.end(JSON.stringify(reply));
  });
  t.after(() => {
    if (server.listening) server.close();
    server.closeAllConnections();
    assert.equal(dirname(realpathSync(dir)), parent);
    rmSync(dir, {recursive:true, force:true, maxRetries:3});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const save = (base = url, credential = token) => writeFileSync(file,
    JSON.stringify({url:base, tokens:{codex:credential, owner:'wrong-credential'}}));
  save();
  async function run(input = event) {
    const child = spawn(process.execPath, [script], {windowsHide:true, timeout:3000,
      env:{...process.env, FOXHUB_STATE:dir, FOXHUB_SESSION:randomUUID()}});
    let output = '', errors = '';
    child.stdout.setEncoding('utf8').on('data', data => output += data);
    child.stderr.setEncoding('utf8').on('data', data => errors += data);
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.equal(errors, '');
    assert.ok(!output.includes(token) && !output.includes(secret));
    return output ? JSON.parse(output) : null;
  }
  return {dir, file, url, save, run, calls, token, reply, server};
}

test('all three events only query the exact session and return trusted reminder text', async t => {
  const {calls, token, run, reply} = await fixture(t);
  for (const hook_event_name of ['SessionStart','UserPromptSubmit','PostToolUse']) {
    reply.unread_latest_seq++;
    const out = await run({...event, hook_event_name, prompt:secret, tool_input:{secret}, tool_response:secret});
    const {hookEventName, additionalContext} = out.hookSpecificOutput;
    assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
    assert.equal(hookEventName, hook_event_name);
    assert.match(additionalContext, /亮灯即读.*2 条.*hub_read.*hub_ack/);
    assert.match(additionalContext,/任务内分工无需重复确认/);
    assert.ok(additionalContext.includes('scope_session=' + session_id));
  }
  assert.equal(calls.length, 3);
  for (const {method, path, headers, body} of calls) {
    assert.equal(method, 'GET');
    assert.equal(path, '/v1/status?scope_session=' + session_id + '&signal=1');
    assert.equal(headers.authorization, 'Bearer ' + token);
    assert.ok(!JSON.stringify(headers).includes(secret));
    assert.equal(body, '');
  }
});

test('a repeated light is quiet but a higher seq at the same count and another session are immediate', async t => {
  const {dir, reply, run} = await fixture(t);
  const burst = await Promise.all([run(), run(), run()]);
  assert.equal(burst.filter(Boolean).length, 1);
  assert.equal(await run(), null);
  reply.unread_latest_seq++;
  assert.ok(await run());
  const hint = join(dir, readdirSync(dir).find(name => name.endsWith('.hint')));
  assert.match(readFileSync(hint,'utf8'), /^foxhub-hint-v1:[0-9a-f]{64}$/);
  utimesSync(hint, 1000000, 1000000);
  assert.ok(await run());
  reply.scope_session = randomUUID();
  assert.ok(await run({...event, session_id:reply.scope_session}));
});

test('subagents, invalid input and FoxHub tool calls never query even with a session in the environment', async t => {
  const {calls, run} = await fixture(t);
  for (const fields of [{agent_id:'child'}, {agent_type:'reviewer'}, {session_id:undefined},
      {session_id:session_id+'&all=1'}, {hook_event_name:'Stop'}, {tool_name:'hub_ack'},
      {tool_name:'mcp__foxhub__hub_read'}, {mcp_tool_name:'hub_status'}])
    assert.equal(await run({...event, ...fields}), null);
  assert.equal(await run('{'), null);
  assert.deepEqual(calls, []);
});

test('direct mail, an unbound session and mismatched status are silent', async t => {
  const {run, reply} = await fixture(t);
  const base = {...reply, unread_direct:5, unread_for_you:5};
  for (const fields of [{unread_group:0}, {directories:[]}, {participant:'zcode'},
      {scope_session:randomUUID()}, {unread_group:'bad'}]) {
    Object.assign(reply, base, fields);
    assert.equal(await run(), null);
  }
});

test('bad credentials, unsafe URLs, redirects, unavailable or slow hubs never block a turn', async t => {
  const {url, save, file, calls, run, reply, server} = await fixture(t);
  for (const base of [url+'/other', url.replace('127.0.0.1', 'localhost'), url.replace('://', '://user@')]) {
    save(base);
    assert.equal(await run(), null);
  }
  save(url, 'bad-token');
  assert.equal(await run(), null);
  writeFileSync(file, 'not JSON');
  assert.equal(await run(), null);
  assert.deepEqual(calls, []);
  save();
  for (const mode of ['redirect','unauthorized','malformed','hang']) {
    reply.mode = mode;
    assert.equal(await run(), null);
  }
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => c.path.startsWith('/v1/status?')));
  server.close();
  await once(server, 'close');
  assert.equal(await run(), null);
});
