// SPDX-License-Identifier: AGPL-3.0-only
import { resolve } from 'node:path';
import { homedir } from 'node:os';

export const VERSION = '0.6.2';
export const ROOT = import.meta.dirname;
export const STATE = resolve(process.env.FOXHUB_STATE || resolve(homedir(), '.foxhub'));
export const PORT = Number(process.env.FOXHUB_PORT || '43132');
if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) throw Error('Invalid FOXHUB_PORT');
export const ROLES = ['zcode', 'codex', 'owner'];
