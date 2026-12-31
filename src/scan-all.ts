/**
 * CLI script: the weekly Maigret re-scan for Pro users, started by hand (.github/workflows/weekly-scan.yml).
 * The server normally does this itself, a little each night (weekly-rescan.ts). This is the backup.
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

import { ensureReportsDir } from "./scanner.js";
import { createScanRow, runUserScan } from "./pipeline.js";
import { failStaleScans } from "./stale-scans.js";
import { loadWeeklyQueue } from "./weekly-rescan.js";

const BUDGET_MS = Number(process.env.SCAN_BUDGET_MINUTES ?? 60) * 60 * 1000;

async function scanAll(): Promise<void> {
  const startedAt = Date.now();
  const outOfTime = () => Date.now() - startedAt > BUDGET_MS;

  await failStaleScans();
  await ensureReportsDir();

  const queue = await loadWeeklyQueue();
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
