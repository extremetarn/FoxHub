// SPDX-License-Identifier: AGPL-3.0-only
// Invoked from hub/ in the portable distribution after the desktop window closes.
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function stop() {
  const state = resolve(process.env.FOXHUB_STATE || join(homedir(), '.foxhub'));
  const file = join(state, 'connection.json');
  if (!existsSync(file)) return 'No running FoxHub instance found.';
  const {url, tokens} = JSON.parse(readFileSync(file, 'utf8'));
  const port = Number(process.env.FOXHUB_PORT || 43132);
  if (url !== 'http://127.0.0.1:' + port) throw Error('Check FOXHUB_PORT and FOXHUB_STATE.');
  const options = {redirect:'error', signal:AbortSignal.timeout(5000)};
  let home;
  try {
    const res = await fetch(url+'/panel-home', options);
    if (!res.ok) throw Error('Service unavailable.');
    home = await res.json();
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return 'FoxHub is already stopped.';
    throw error;
  }
  const connector = join(import.meta.dirname,'agent.mjs');
  if (home.connector?.toLowerCase() !== connector.toLowerCase()) {
    throw Error('A different installation is running. Use its own stop command.');
  }
  // The service drains pending group creations and exits. Only an open window restarts it.
  const result = await fetch(url+'/v1/admin/restart', {
    method:'POST', redirect:'error', signal:AbortSignal.timeout(65000),
    headers:{authorization:'Bearer '+tokens.owner, 'content-type':'application/json'}, body:'{}'
  });
  if (!result.ok || !(await result.json()).restarting) throw Error('Shutdown failed.');
  for (let attempt = 0; attempt < 20; attempt++) {
    await delay(250);
    try { await fetch(url+'/health', {redirect:'error',signal:AbortSignal.timeout(1500)}); }
    catch (error) { if (error.cause?.code === 'ECONNREFUSED') return 'FoxHub stopped.'; }
  }
  throw Error('Close all FoxHub windows and try again.');
}

try { console.log(await stop()); }
catch (error) { console.error(error.message); process.exitCode=1; }
