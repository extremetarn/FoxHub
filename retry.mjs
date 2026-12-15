// SPDX-License-Identifier: AGPL-3.0-only
// Waits before each automatic retry of a send the host explicitly rejected; the last one repeats
// until a retry is accepted or rejectRetryAt() reaches a limit. The extension queue and the
// adapter hand-off share this schedule, so a rejected send is retried alike on both paths.
export const REJECT_RETRY_MS = [2000, 5000, 10000, 30000, 60000];
export const REJECT_MAX_ATTEMPTS = 200;
export const REJECT_WINDOW_MS = 24 * 60 * 60 * 1000;
// When the next retry of a rejected send is due, counted from the moment of that rejection, or
// null once either limit rules out further retries.
export function rejectRetryAt(rejections, firstRejectedAt, at) {
  if (rejections >= REJECT_MAX_ATTEMPTS || at - Date.parse(firstRejectedAt) >= REJECT_WINDOW_MS) return null;
  return new Date(at + REJECT_RETRY_MS[Math.min(rejections, REJECT_RETRY_MS.length) - 1]).toISOString();
}
export function rejectRetryPending(d, at = Date.now()) {
  return !!d.retry_at && d.rej_attempts < REJECT_MAX_ATTEMPTS && at - Date.parse(d.first_rejected_at) < REJECT_WINDOW_MS;
}
