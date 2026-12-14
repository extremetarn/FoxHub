// SPDX-License-Identifier: AGPL-3.0-only
// Disposable local demo. No model or existing FoxHub installation is required.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { once } from 'node:events';


const root = resolve(import.meta.dirname, '..');
const state = mkdtempSync(join(tmpdir(), 'foxhub-demo-'));
const child = spawn(process.execPath, [join(root,'server.mjs')], {
  env: {...process.env, FOXHUB_STATE: state, FOXHUB_PORT:'0', FOXHUB_SOURCE_URL:''},
  stdio: ['ignore','pipe','inherit'], windowsHide:true
});
const stopped = once(child, 'exit');
const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
child.once('exit', stop);

async function call(url, path, body, token) {
  const result = await fetch(url + path, {
    method: body ? 'POST' : 'GET',
    headers: {'content-type':'application/json', ...(token ? {authorization:'Bearer '+token} : {})},
    body: body ? JSON.stringify(body) : undefined,
    signal: controller.signal
  });
  const data = await result.json();
  if (!result.ok) throw Error(data.error);
  return data;
}

async function listen(url, token, respond) {
  while (!controller.signal.aborted) {
    const {messages} = await call(url, '/v1/agent/wait', null, token);
    for (const msg of messages) {
      await call(url, '/v1/agent/send', {
        scope_session: msg.scope_session, mentions: [], body: respond(msg.body),
        idempotency_key: 'demo-' + msg.id
      }, token);
      await call(url, '/v1/agent/ack', {scope_session: msg.scope_session, seq: msg.seq}, token);
    }
  }
}

try {
  const lines = createInterface({input:child.stdout});
  const [line] = await Promise.race([once(lines,'line'),stopped.then(()=>{throw Error('Demo startup failed');})]);
  const {url} = JSON.parse(line);
  const agents = [
    {id:'agent-echo-bot', name:'Echo', respond:body=>'收到「'+body.slice(0,240)+'」'},
    {id:'agent-count', name:'Counter', respond:body=>'这条消息有 '+Array.from(body).length+' 个字符。'}
  ];
  for (const a of agents) {
    const data = await call(url,'/v1/agent/register',{
      id:a.id, name:a.name, access:'http', signal:'wait', wake:true
    });
    a.token=data.token;
  }
  const {group} = await call(url, '/v1/groups', {
    name:'FoxHub 演示', agents:agents.map(a=>a.id), omit:['codex','zcode'], request_id:crypto.randomUUID()
  });
  await call(url, '/v1/groups/'+group.group_id+'/send', {
    body:'你好，FoxHub！',mentions:agents.map(a=>a.id),idempotency_key:crypto.randomUUID()
  });
  console.log('FoxHub demo · '+url+'/panel');
  console.log('只在临时目录保存演示数据。请勿输入真实资料。按 Ctrl+C 结束。');
  await Promise.all(agents.map(a=>listen(url,a.token,a.respond)));
} catch (error) {
  if (!controller.signal.aborted) throw error;
} finally {
  stop();
  if (child.exitCode===null && child.signalCode===null) child.kill();
  await stopped;
  rmSync(state, {recursive:true,force:true,maxRetries:5,retryDelay:150});
}
