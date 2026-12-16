// SPDX-License-Identifier: AGPL-3.0-only
// Import once per scope. Wait for handoff_pending > 0, then call ready() when
// the host can accept one input. Only the recipient can ACK.
export function createAgentPlugin({url, token, scope_session, project_id, session_id, host, timeoutMs = 15000}) {
  const base = new URL(url);
  if (base.protocol !== 'http:' || !['127.0.0.1','localhost'].includes(base.hostname) ||
      base.username || base.password || base.search || base.hash || base.pathname !== '/')
    throw Error('Expected a local FoxHub URL');
  if (!/^[a-f0-9]{64}$/.test(token) || typeof scope_session !== 'string' || !scope_session.trim() ||
      typeof host?.send !== 'function')
    throw Error('A card token, scope_session and host.send are required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000)
    throw Error('Keep the host timeout below the 90-second hand-off lease (1–60000 ms)');

  async function invoke(method, fields) {
    const controller = new AbortController();
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => { reject(Error('Host callback timed out')); controller.abort(); }, timeoutMs);
    });
    try {
      return await Promise.race([host[method]({...fields,signal:controller.signal}), deadline]);
    } finally { clearTimeout(timer); }
  }

  async function api(path, body, {timeout=0,signal}={}) {
    const endpoint = new URL('/v1/agent/' + path, base);
    if (path === 'signal') endpoint.search = new URLSearchParams({scope_session,timeout});
    const payload = body ? JSON.stringify({scope_session,...body}) : undefined;
    // The exact same receipt can be replayed after a lost response. Claiming
    // work or sending input again would risk a second delivery.
    const retries = path === 'result' ? [100,300] : [];
    for (;;) {
      const deadline = AbortSignal.timeout(timeout * 1000 + 5000);
      let response;
      try {
        response = await fetch(endpoint, {
          method:body ? 'POST' : 'GET', redirect:'error', body:payload,
          headers:{authorization:'Bearer ' + token, 'content-type':'application/json'},
          signal:signal ? AbortSignal.any([signal,deadline]) : deadline
        });
        if (response.ok) return await response.json();
        await response.body?.cancel();
        throw Error('FoxHub ' + path + ' HTTP ' + response.status);
      } catch (error) {
        if (!retries.length || (response && !response.ok && response.status < 500)) throw error;
        await new Promise(resolve => setTimeout(resolve,retries.shift()));
      }
    }
  }

  // Signal-only long poll. The host decides when it is safe to call ready(),
  // which verifies the current project and session before taking any input.
  async function waitForWork({timeout=20,signal}={}) {
    if (!Number.isInteger(timeout) || timeout < 0 || timeout > 25)
      throw RangeError('Expected an integer timeout in seconds (0–25)');
    signal?.throwIfAborted();
    const s = await api('signal', undefined, {timeout,signal});
    const valid = (count,seq) => Number.isSafeInteger(count) && count >= 0 &&
      (count === 0 ? seq === null : Number.isSafeInteger(seq) && seq > 0);
    if (s?.scope_session !== scope_session || typeof s.participant !== 'string' ||
        !/^agent-[a-z0-9][a-z0-9_-]{0,39}$/.test(s.participant) ||
        typeof s.group_id !== 'string' || !s.group_id.trim() ||
        !valid(s.unread_group,s.unread_latest_seq) || !valid(s.handoff_pending,s.handoff_latest_seq) ||
        !(s.wake_latest_seq === null || (Number.isSafeInteger(s.wake_latest_seq) &&
          s.wake_latest_seq > 0 && s.wake_latest_seq <= s.unread_latest_seq)))
      throw Error('Invalid or unsupported FoxHub plugin signal');
    return s;
  }

  async function announce() {
    const {card,handoff} = await api('me?handoff=v1');
    return {enabled:card.adapter?.transport === 'hand-off' && !!card.capabilities?.send,
      preflight:handoff?.preflight === true};
  }

  async function resolveBinding() {
    const {card,groups,handoff} = await api('me?handoff=v1');
    if (card.adapter?.transport !== 'hand-off' || !card.capabilities?.send)
      throw Error('An owner-enabled plugin card with single-item hand-off is required');
    const group = groups.find(g => g.scope === scope_session);
    if (!group || (group.project?.project_id ?? null) !== (project_id ?? null) ||
        (group.project?.session_id ?? null) !== (session_id ?? null))
      throw Error('This scope is not bound to the current project and session');
    const binding = {group_id:group.group_id, scope_session, project_id, session_id};
    return {binding, capabilities:card.capabilities, preflight:handoff?.preflight === true};
  }

  // Check this exact operation. Never infer completion from an idle session.
  async function observe({binding,capabilities}, {seq,attempt}) {
    if (!capabilities.inspect_delivery) return {state:'unobservable'};
    if (!Number.isSafeInteger(seq) || !attempt) throw Error('Missing delivery identity');
    let state;
    try { state = await invoke('inspectDelivery', {...binding,seq,attempt}); }
    catch { state = 'inspection_error'; }
    if (!['running','terminal'].includes(state)) state = 'inspection_error';
    return api('inspect', {seq,attempt,state});
  }

  async function once() {
    const context = await resolveBinding();
    const {binding,capabilities} = context;
    let target;
    if (capabilities.read_state) {
      try {
        const {status,waitingFor} = await invoke('readState', binding);
        if (status !== 'idle' && !(status === 'waiting' && waitingFor === 'input'))
          return {parked:'target'};
        target = status === 'idle' ? {status} : {status,waitingFor};
      } catch { return {parked:'target'}; }
    }
    const {handed,has_more,parked} = await api('ready', {target,limit:1});
    if (!handed.length) return {parked:parked ?? 'empty'};
    const [{seq,attempt,prompt,message_id}] = handed;
    // A host which loads the session asynchronously can call recheck again
    // immediately before insertion. Older Hubs do not offer that check.
    const recheck = context.preflight ? async () => {
      const status = await api('inspect?' + new URLSearchParams({scope_session,seq,attempt}));
      return status.attempt === attempt && status.current === true;
    } : undefined;
    let admission = 'unknown', in_flight = 'unknown';
    let started = false;
    try {
      if (recheck && !await recheck()) return {seq,attempt,parked:'stale'};
      // Return the admission immediately, without waiting for the run to finish.
      started = true;
      const r = await invoke('send', {...binding,seq,attempt,prompt,message_id,recheck});
      if ((r.attempt === undefined || r.attempt === attempt) &&
          (r.seq === undefined || r.seq === seq) &&
          ['accepted','rejected','failed','unknown'].includes(r.admission)) {
        admission = r.admission;
        if (typeof r.in_flight === 'boolean') in_flight = r.in_flight;
      }
    } catch {
      if (!started) { admission = 'rejected'; in_flight = false; }
    }
    // Never send again on a lost receipt. Only the Hub issues new attempts.
    const result = await api('result', {seq,attempt,admission,in_flight});
    const state = result.delivery?.state ?? result.state;
    if (result.recorded && state === 'sent' && capabilities.inspect_delivery)
      await observe(context, {seq,attempt});
    return {seq,attempt,state,has_more};
  }

  let pending;
  return {
    announce,
    waitForWork,
    ready() { return pending ??= once().finally(() => { pending = undefined; }); },
    async inspect(receipt) { return observe(await resolveBinding(), receipt); }
  };
}
