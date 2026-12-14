// SPDX-License-Identifier: AGPL-3.0-only
// A single message per invocation. Keep stdout reserved for the response.
import { readFileSync } from 'node:fs';
const {message} = JSON.parse(readFileSync(0, 'utf8'));
const body = String(message.body).slice(0, 1000);
console.log(JSON.stringify({ack: true, reply: '收到「' + body + '」'}));
