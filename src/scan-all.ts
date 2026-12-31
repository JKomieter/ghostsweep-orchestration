/**
 * CLI script: the weekly Maigret re-scan for Pro users, run by GitHub Actions (.github/workflows/weekly-scan.yml).
 * Phone selectors are skipped: Maigret only searches usernames.
 *
 * Usage:
 *   npx tsx src/scan-all.ts
 *
 * Stops starting new work after SCAN_BUDGET_MINUTES, well before the job's own limit, so no scan is cut off
 * halfway. Whoever is left has waited longest, so the next run starts with them (weekly-queue.ts).
 *
 * Sends no email: new public profiles reach users in the weekly digest (ghostsweep-api
 * scripts/weekly-digest.ts), which runs after this.
 */
import { config } from "dotenv";
config();

import supabase from "./supabase.js";
import { ensureReportsDir } from "./scanner.js";
import { createScanRow, runUserScan } from "./pipeline.js";
import { failStaleScans } from "./stale-scans.js";
import { buildWeeklyQueue, weeklyUsers, type QueueSelector, type SubscriptionRow } from "./weekly-queue.js";

const BUDGET_MS = Number(process.env.SCAN_BUDGET_MINUTES ?? 60) * 60 * 1000;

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

async function scanAll(): Promise<void> {
  const startedAt = Date.now();
  const outOfTime = () => Date.now() - startedAt > BUDGET_MS;

  await failStaleScans();
  await ensureReportsDir();

  const [subscriptions, selectors] = await Promise.all([
    loadAll<SubscriptionRow>((from, to) =>
      // Pro Annual is stored as "pro" too: the database's plan type has no "sentinel", and asking for it is an error
      supabase.from("user_subscriptions").select("user_id, current_plan, renews_at").eq("current_plan", "pro").order("id").range(from, to)
    ),
    loadAll<QueueSelector>((from, to) =>
      supabase.from("user_selectors").select("id, user_id, selector_type, selector_value, last_scanned_at").neq("selector_type", "phone").order("id").range(from, to)
    ),
  ]);

  const queue = buildWeeklyQueue(selectors, weeklyUsers(subscriptions));
  console.log(`[scan-all] ${queue.length} Pro user(s) are due a re-scan.`);

  let users = 0;
  let failed = 0;
  const worker = async () => {
    while (!outOfTime()) {
      const next = queue[users];
      if (!next) return;
      users++;
      const scanId = await createScanRow(next.userId);
      const outcome = await runUserScan(next.userId, next.selectors, { scanId, stopEarly: outOfTime });
      failed += outcome.failed;
    }
  };
  // Two at a time: as many deep checks as scanner.ts lets run at once
  await Promise.all([worker(), worker()]);

  console.log(`[scan-all] Scanned ${users} of ${queue.length} user(s), ${failed} selector error(s).`);
  if (users < queue.length) console.log("[scan-all] Out of time. The next run starts with the rest.");
}

scanAll()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("[scan-all] Fatal error:", err);
    process.exit(1);
  });
