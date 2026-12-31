/**
 * Who the weekly re-scan covers, and in what order. It's a Pro feature (the web app's lib/plans.ts), and it
 * used to run through every user in sign-up order until the job was cut off, so most Pro users never got one.
 */
import { resolvePlan } from "./plans.js";

/** A re-scan is due once the last one is this old. Under 7 days, so a weekly run never skips someone by minutes. */
export const RESCAN_AFTER_MS = 6 * 24 * 60 * 60 * 1000;

export interface QueueSelector {
  id: string;
  user_id: string;
  selector_type: string;
  selector_value: string;
  last_scanned_at: string | null;
}

export interface SubscriptionRow {
  user_id: string;
  current_plan: string | null;
  renews_at: string | null;
}

/** Users with a current Pro plan. Buster is a one-off and has no weekly re-scan. */
export function weeklyUsers(rows: SubscriptionRow[], now = new Date()): Set<string> {
  return new Set(rows.filter((r) => ["pro", "sentinel"].includes(resolvePlan(r, now))).map((r) => r.user_id));
}

const lastScan = (s: QueueSelector) => (s.last_scanned_at ? new Date(s.last_scanned_at).getTime() : 0);

/**
 * Each user's due selectors. Users go in order of their latest scan, oldest first, so a run that stops early
 * carries on where it left off, and one username that always times out can't keep its owner at the front.
 */
export function buildWeeklyQueue(
  selectors: QueueSelector[],
  users: Set<string>,
  now = Date.now()
): { userId: string; selectors: QueueSelector[] }[] {
  const byUser = new Map<string, QueueSelector[]>();
  for (const s of selectors) {
    if (s.selector_type === "phone" || !users.has(s.user_id)) continue;
    byUser.set(s.user_id, [...(byUser.get(s.user_id) ?? []), s]);
  }
  return [...byUser]
    .map(([userId, all]) => ({
      userId,
      latest: Math.max(...all.map(lastScan)),
      selectors: all.filter((s) => now - lastScan(s) >= RESCAN_AFTER_MS).sort((a, b) => lastScan(a) - lastScan(b)),
    }))
    .filter((u) => u.selectors.length > 0)
    .sort((a, b) => a.latest - b.latest)
    .map(({ userId, selectors }) => ({ userId, selectors }));
}
