/**
 * Teaser scan module.
 *
 * Runs a lightweight Maigret scan (top 500 sites) for unauthenticated leads.
 * Creates a shadow_scans row with status "scanning", spawns Maigret in the
 * background, streams discovered profiles into shadow_profiles with
 * is_teaser = true, and emails the result when done.
 */
import supabase from "./supabase.js";
import { trackScan } from "./stale-scans.js";
import { executeMaigretScan } from "./scanner.js";
import { buildIdentity, verifyProfiles } from "./verification.js";
import { isSensitiveProfile } from "./sensitive-sites.js";
import { categorizeSite, sendTeaserReportEmail } from "./email.js";

const TEASER_TOP_SITES = 500;

// ── Types ───────────────────────────────────────────────────────────

interface TeaserShadowProfile {
  site_name: string;
  profile_url: string;
  scan_id: string;
  is_teaser: boolean;
  last_verified_at: string;
}

// ── Core logic ──────────────────────────────────────────────────────

/**
 * Create the initial shadow_scans row for a teaser scan.
 * Returns the generated scan id.
 */
export async function createTeaserScan(
  username: string,
  email?: string
): Promise<string> {
  const { data, error } = await supabase
    .from("shadow_scans")
    .insert({
      status: "scanning",
      progress: 5,
      message: "Initializing teaser scan…",
    })
    .select("id")
    .single();

  if (error) {
    console.error("[teaser] Failed to create scan row:", error.message);
    throw error;
  }

  console.log(`[teaser] Created scan ${data.id} for "${username}"${email ? ` (${email})` : ""}`);
  return data.id as string;
}

/**
 * Run the full teaser pipeline in the background.
 *
 *  1. Execute Maigret with --top 500 --json simple
 *  2. Parse the report, drop adult/dating sites and confirm each profile is real
 *  3. Insert results into shadow_profiles with is_teaser = true
 *  4. Increment progress by ~10 % for every 50 sites processed
 *  5. Mark scan as completed
 *  6. Email the teaser report to the lead
 */
export function runTeaserScan(scanId: string, username: string, email?: string): Promise<void> {
  return trackScan(scanId, () => teaserScan(scanId, username, email));
}

async function teaserScan(scanId: string, username: string, email?: string): Promise<void> {
  try {
    // ── 1. Run Maigret (top 500 sites) ────────────────────────────
    await updateTeaserProgress(scanId, 10, "scanning", `Scanning the top ${TEASER_TOP_SITES} sites…`);
    const results = await executeMaigretScan(username, { topSites: TEASER_TOP_SITES });

    // ── 2. Filter results ─────────────────────────────────────────
    await updateTeaserProgress(scanId, 50, "scanning", "Checking each profile is real…");

    // Anyone can type anyone's username here, so adult and dating sites are left out
    const safe = results.filter((r) => !isSensitiveProfile(r.url, r.tags));
    const claimed = await verifyProfiles(safe, buildIdentity(""), username);
    console.log(`[teaser] ${claimed.length} confirmed profiles out of ${results.length} sites.`);

    // ── 3. Insert profiles in batches, updating progress ──────────
    const now = new Date().toISOString();
    const BATCH_SIZE = 50;
    let inserted = 0;

    for (let i = 0; i < claimed.length; i += BATCH_SIZE) {
      const batch = claimed.slice(i, i + BATCH_SIZE);

      const records: TeaserShadowProfile[] = batch.map((r) => ({
        site_name: r.siteName,
        profile_url: r.url,
        scan_id: scanId,
        is_teaser: true,
        last_verified_at: now,
      }));

      const { error: upsertErr } = await supabase
        .from("shadow_profiles")
        .upsert(records);

      if (upsertErr) {
        console.error(`[teaser] Batch upsert error:`, upsertErr.message);
        // Continue with remaining batches
      } else {
        inserted += batch.length;
      }

      // Increment progress: 50 → 90 range, scaled by batches processed
      const batchesDone = Math.floor(i / BATCH_SIZE) + 1;
      const totalBatches = Math.ceil(claimed.length / BATCH_SIZE);
      const progress = Math.min(90, 50 + Math.round((batchesDone / totalBatches) * 40));
      await updateTeaserProgress(scanId, progress, "scanning", `Saved ${inserted} of ${claimed.length} profiles…`);
    }

    console.log(`[teaser] Inserted ${inserted} teaser profiles for scan ${scanId}.`);

    // ── 4. Update found_count & mark completed ────────────────────
    await supabase
      .from("shadow_scans")
      .update({
        status: "completed",
        progress: 100,
        found_count: inserted,
        message: "Scan complete.",
        completed_at: new Date().toISOString(),
      })
      .eq("id", scanId);

    console.log(`[teaser] ✅ Scan ${scanId} completed.`);

    // ── 6. Email teaser results (only if email was provided) ──────
    if (email) {
      try {
        // Fetch top 5 discovered profiles for the email teaser
        const { data: topProfiles } = await supabase
          .from("shadow_profiles")
          .select("site_name")
          .eq("scan_id", scanId)
          .eq("is_teaser", true)
          .limit(5);

        const topSites = (topProfiles ?? []).map((p: { site_name: string }) => ({
          siteName: p.site_name,
          category: categorizeSite(p.site_name),
        }));

        await sendTeaserReportEmail({
          to: email,
          username,
          totalProfiles: inserted,
          topSites,
        }, scanId);
      } catch (emailErr) {
        console.error("[teaser] Failed to send teaser email:", emailErr);
      }
    } else {
      console.log(`[teaser] No email provided — skipping teaser email.`);
    }
  } catch (err) {
    // Mark scan as failed
    console.error(`[teaser] Pipeline error for scan ${scanId}:`, err);
    await supabase
      .from("shadow_scans")
      .update({
        status: "failed",
        message: `Scan failed: ${err instanceof Error ? err.message : String(err)}`,
        completed_at: new Date().toISOString(),
      })
      .eq("id", scanId);
  }
}

// ── Helpers ─────────────────────────────────────────────────────────

async function updateTeaserProgress(
  scanId: string,
  progress: number,
  status: string,
  message: string
): Promise<void> {
  const { error } = await supabase
    .from("shadow_scans")
    .update({ progress, status, message })
    .eq("id", scanId);

  if (error) {
    console.error(`[teaser] Progress update failed for ${scanId}:`, error.message);
  } else {
    console.log(`[teaser] Scan ${scanId} → ${message} (${progress}%)`);
  }
}
