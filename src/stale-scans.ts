/**
 * Scans that died with their process. Their row stayed on "scanning" forever, and the web app won't start a
 * new scan while one is unfinished, so the user was locked out of scanning.
 */
import supabase from "./supabase.js";

const UNFINISHED = ["starting", "scanning", "processing"];
/** Longer than any real scan: the slowest seen took under 6 hours. */
export const STALE_AFTER_MS = 12 * 60 * 60 * 1000;
export const INTERRUPTED = "Scan failed: it was interrupted. Please run it again.";

const failed = () => ({ status: "failed", message: INTERRUPTED, completed_at: new Date().toISOString() });

/** Mark long-dead scans as failed. Returns how many. Never throws: it runs on a timer. */
export async function failStaleScans(now = Date.now()): Promise<number> {
  try {
    const { data, error } = await supabase
      .from("shadow_scans")
      .update(failed())
      .in("status", UNFINISHED)
      .lt("created_at", new Date(now - STALE_AFTER_MS).toISOString())
      .select("id");
    if (error) throw new Error(error.message);
    if (data.length > 0) console.log(`[stale-scans] Marked ${data.length} dead scan(s) as failed.`);
    return data.length;
  } catch (err) {
    console.error("[stale-scans] Could not check for dead scans:", err instanceof Error ? err.message : err);
    return 0;
  }
}

/** Scans this process is running now. */
const active = new Set<string>();

export async function trackScan<T>(scanId: string | undefined, work: () => Promise<T>): Promise<T> {
  if (!scanId) return work();
  active.add(scanId);
  try {
    return await work();
  } finally {
    active.delete(scanId);
  }
}

/** On shutdown: the scans still running can't finish, so say so now. */
export async function failActiveScans(): Promise<void> {
  if (active.size === 0) return;
  const { error } = await supabase
    .from("shadow_scans")
    .update(failed())
    .in("id", [...active])
    .in("status", UNFINISHED);
  if (error) console.error("[stale-scans] Could not mark interrupted scans:", error.message);
}
