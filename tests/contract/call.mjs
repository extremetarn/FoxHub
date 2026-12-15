// SPDX-License-Identifier: AGPL-3.0-only
// One request to a hub on this machine, made from a child process so that a caller which has to
// stay synchronous can still talk to the real hub over HTTP. Prints the answer as JSON. Anything
// other than a 2xx status is printed with its status and ends the process with code 1.
// usage: node call.mjs GET|POST <url> [token] [json-body]
const [method, url, token, body] = process.argv.slice(2);
const exit = out => {
  console.log(JSON.stringify(out));
  process.exit(out.status >= 200 && out.status < 300 ? 0 : 1);
};
// The agent routes and the one owner route that creates a card, on a hub on this machine.
if (!/^http:\/\/127\.0\.0\.1:\d+\/(v1\/|panel-card$)/.test(url ?? '') || !/^(GET|POST)$/.test(method ?? '')) exit({ status: 0, error: 'only a local hub address may be called' });
try {
  const response = await fetch(url, {
    method,
    headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body || undefined,
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  exit({ status: response.status, data });
} catch (error) {
  exit({ status: 0, error: String(error?.message || error) });
}
