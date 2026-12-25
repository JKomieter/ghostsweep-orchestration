/**
 * Subscription plans and what each one gets from a scan.
 *
 * The plan comes from user_subscriptions, by the same rule as the web app (lib/entitlements.ts) and
 * ghostsweep-api. Anything that isn't a current paid plan (including no row at all) is free.
 */
import supabase from "./supabase.js";
import type { MaigretScanOptions } from "./scanner.js";

/** Plans that get the full all-sites Maigret scan. "sentinel" is Pro Annual, which the database stores as "pro". */
export const PAID_PLANS = new Set(["pro", "sentinel", "buster"]);

/** The plan in effect now. Buster is a one-time purchase and never lapses; Pro ends at renews_at. */
export function resolvePlan(
  row: { current_plan?: string | null; renews_at?: string | null } | null | undefined,
  now = new Date()
): string {
  const plan = row?.current_plan;
  if (plan === "buster") return plan;
  if (plan === "pro" || plan === "sentinel") {
    return row?.renews_at && new Date(row.renews_at) > now ? plan : "free";
  }
  return "free";
}

export async function getUserPlan(userId: string): Promise<string> {
  const { data, error } = await supabase
    .from("user_subscriptions")
    .select("current_plan, renews_at")
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    // Fall back to the cheaper scan rather than failing the whole scan.
    console.warn(`[plans] Could not read plan for ${userId}, using free:`, error.message);
    return "free";
  }
  return resolvePlan(data);
}

/**
 * Maigret options for a user: paid plans scan every site Maigret knows
 * (3,000+), free plans scan the top 500.
 */
export async function getScanOptions(userId: string): Promise<MaigretScanOptions> {
  const plan = await getUserPlan(userId);
  const allSites = PAID_PLANS.has(plan);
  console.log(`[plans] User ${userId} is on "${plan}" → ${allSites ? "all sites" : "top 500 sites"}.`);
  return allSites ? { allSites: true } : {};
}
