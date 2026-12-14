// SPDX-License-Identifier: AGPL-3.0-only
export function validUuid(v) { return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v || ''); }
export function validText(v, name, max = 16000) {
  if (typeof v !== 'string' || !v.trim() || v.length > max) return false;
  return true;
}
export function validateSend(input) {
  if (!input || typeof input !== 'object') return 'Expected object';
  if (!validUuid(input.thread_id)) return 'Invalid thread_id';
  if (!validText(input.body, 'body')) return 'Invalid body';
  if (!validText(input.idempotency_key, 'idempotency_key', 128)) return 'Invalid idempotency_key';
  return null;
}
export function validateSendUnknownFields(input) {
  const unknown = Object.keys(input).filter(k => !['thread_id', 'body', 'idempotency_key'].includes(k));
  return unknown.length ? `Unknown field: ${unknown[0]}` : null;
}
export function validateList(params) {
  const limit = params?.limit;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 50)) return 'Invalid limit';
  return null;
}
export function validateRead(params) {
  const limit = params?.limit;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 20)) return 'Invalid limit';
  if (!validUuid(params?.thread_id)) return 'Invalid thread_id';
  return null;
}
export function validateDeliveryCursor(after) {
  if (after !== undefined && (!Number.isSafeInteger(after) || after < 0)) return 'Invalid cursor';
  return null;
}
