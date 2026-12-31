/**
 * The weekly Maigret re-scan for Pro users, done on our server a little each night. It used to be one GitHub
 * Actions job, which was too slow to reach everyone and used up the minutes our other jobs need.
 *
 * One username at a time, at the lowest priority and outside the slots user scans share, and none is started
 * while a user's own scan is running. It writes no shadow_scans row: an unfinished one stops the user from
 * starting a scan, and one cut off by a deploy would tell them a scan they never started had failed.
 *
 * Sends no email: new public profiles reach users in the weekly digest (ghostsweep-api scripts/weekly-digest.ts).
 */
import * as Sentry from "@sentry/node";
import supabase from "./supabase.js";
import { runUserScan } from "./pipeline.js";
import { userScansRunning } from "./scanner.js";
import { buildWeeklyQueue, weeklyUsers, type QueueSelector, type SubscriptionRow } from "./weekly-queue.js";

/** UTC hours in which a re-scan may start: the quietest part of the day for user scans. */
const START_HOUR = 3;
const END_HOUR = 8;
const CHECK_EVERY_MS = 60 * 1000;
/** A username that failed waits for the next night, so it can't hold up the others. */
const RETRY_AFTER_MS = 20 * 60 * 60 * 1000;

type Queue = { userId: string; selectors: QueueSelector[] }[];

/** Every row, a page at a time (PostgREST caps responses at 1000). */
async function loadAll<T>(page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>): Promise<T[]> {
  const rows: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await page(from, from + 999);
    if (error) throw new Error(error.message);
    const batch = (data ?? []) as T[];
    rows.push(...batch);
    if (batch.length < 1000) return rows;
  }
}

/** Pro users who are due a re-scan, longest wait first. Phone selectors are skipped: Maigret only searches usernames. */
export async function loadWeeklyQueue(): Promise<Queue> {
  const [subscriptions, selectors] = await Promise.all([
    loadAll<SubscriptionRow>((from, to) =>
      // Pro Annual is stored as "pro" too: the database's plan type has no "sentinel", and asking for it is an error
      supabase.from("user_subscriptions").select("user_id, current_plan, renews_at").eq("current_plan", "pro").order("id").range(from, to)
    ),
    loadAll<QueueSelector>((from, to) =>
      supabase.from("user_selectors").select("id, user_id, selector_type, selector_value, last_scanned_at").neq("selector_type", "phone").order("id").range(from, to)
    ),
  ]);
  return buildWeeklyQueue(selectors, weeklyUsers(subscriptions));
}

export interface RescanDeps {
  loadQueue: () => Promise<Queue>;
  scan: (selector: QueueSelector) => Promise<unknown>;
  userScansRunning: () => number;
}

const realDeps: RescanDeps = {
  loadQueue: loadWeeklyQueue,
  scan: (selector) =>
    runUserScan(selector.user_id, [selector], {
      background: true,
      onSelectorError: (s, err) => Sentry.captureException(err, { tags: { job: "weekly-rescan", selector_type: s.selector_type }, extra: { userId: s.user_id } }),
    }),
  userScansRunning,
};

/** Returns the check to run on a timer: it re-scans one username, or does nothing if now isn't the time. Never throws. */
export function createRescanner(deps: RescanDeps = realDeps): (now?: Date) => Promise<boolean> {
  const tried = new Map<string, number>();
  let busy = false;

  return async (now = new Date()) => {
    const hour = now.getUTCHours();
    if (busy || hour < START_HOUR || hour >= END_HOUR || deps.userScansRunning() > 0) return false;
    busy = true;
    try {
      for (const [id, at] of tried) if (now.getTime() - at >= RETRY_AFTER_MS) tried.delete(id);
      const waiting = (await deps.loadQueue()).flatMap((u) => u.selectors).filter((s) => !tried.has(s.id));
      const next = waiting[0];
      if (!next) return false;
      tried.set(next.id, now.getTime());
      const startedAt = Date.now();
      await deps.scan(next);
      console.log(`[weekly-rescan] One username checked in ${Math.round((Date.now() - startedAt) / 1000)}s, ${waiting.length - 1} still due.`);
      return true;
    } catch (err) {
      Sentry.captureException(err, { tags: { job: "weekly-rescan" } });
      console.error("[weekly-rescan] Failed:", err instanceof Error ? err.message : err);
      return false;
    } finally {
      busy = false;
    }
  };
}

/** Only where WEEKLY_RESCAN is "on" (set in the Dockerfile): local runs use the live database too. */
export function startWeeklyRescan(): void {
  if (process.env.WEEKLY_RESCAN !== "on") return;
  const check = createRescanner();
  setInterval(() => void check(), CHECK_EVERY_MS).unref();
  console.log(`[weekly-rescan] On, from ${START_HOUR}:00 to ${END_HOUR}:00 UTC.`);
}
