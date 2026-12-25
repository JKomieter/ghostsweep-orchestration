/**
 * The user's Privacy Score (0-100, higher is better): the number the dashboard shows, for the PDF
 * report and scan email. Worked out live, so nothing here is stored.
 *
 * Mirrors the web app: lib/risk-score.ts (privacyScore), lib/privacy-score.ts, and isAccountRow in
 * lib/account-risk.ts. Keep them in step.
 */
import { protectedReason } from "./protected-senders.js";
import { fetchAll } from "./report-breaches.js";
import supabase from "./supabase.js";

const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

/** Categories that hold sensitive data, and the rest the web app rates. Others go by the sender's domain. */
const SENSITIVE_CATEGORIES = new Set([
  "Financial & Payments", "Government & Identity", "Email & Communication", "Health & Fitness", "Cloud & Storage",
]);
const OTHER_CATEGORIES = new Set([
  "Dating", "Shopping & E-commerce", "Travel & Transportation", "Telecom & Utilities", "Food & Delivery",
  "Social Media", "Productivity & Work", "AI Tools", "Developer & Tech", "Security & Privacy", "Education",
  "Streaming & Entertainment", "Gaming",
]);

/** The most each factor takes off, and how fast it gets there: max * (1 - e^(-count / scale)) */
const FACTORS = {
  breached: { max: 30, scale: 1.5 },
  sensitiveUnused: { max: 25, scale: 12 },
  unused: { max: 20, scale: 25 },
  footprint: { max: 10, scale: 150 },
} as const;

export interface AccountRow {
  id: string;
  service_id: string | null;
  is_spam: boolean | null;
  is_account: boolean | null;
  status: string | null;
  source: string | null;
  last_seen_at: string | null;
  services: { category: string | null; domain: string | null } | null;
}

function isAccount(row: AccountRow): boolean {
  const reason = protectedReason(row.services);
  if (reason && reason !== "shipping") return true;
  const evidence =
    row.is_account !== false ||
    (row.status != null && row.status !== "unsubscribed") ||
    (row.source != null && row.source !== "gmail");
  if (!evidence) return false;
  if (reason === "shipping") return true;
  return row.is_spam !== true && row.services?.category !== "Newsletter";
}

function isSensitive({ services }: AccountRow): boolean {
  const category = services?.category;
  if (category && SENSITIVE_CATEGORIES.has(category)) return true;
  if (category && OTHER_CATEGORIES.has(category)) return false;
  return ["financial", "government", "healthcare", "email_provider"].includes(protectedReason(services) ?? "");
}

/** null when the user has no accounts to score: 100 would read as an all-clear. */
export function privacyScore(
  rows: AccountRow[],
  /** Services with a breach linked to them */
  breachedServices: Set<string>,
  /** user_services ids with a deletion request */
  closed: Set<string>,
  now = new Date()
): number | null {
  const accounts = rows.filter(isAccount);
  if (accounts.length === 0) return null;

  // Breaches only count against services the user still has
  const owned = new Set(rows.filter((r) => r.status !== "deleted").map((r) => r.service_id));
  let breached = 0, sensitiveUnused = 0, unused = 0, total = 0;
  for (const row of accounts) {
    if (closed.has(row.id)) continue;
    total++;
    const isUnused = !!row.last_seen_at && now.getTime() - new Date(row.last_seen_at).getTime() >= YEAR_MS;
    if (row.service_id && owned.has(row.service_id) && breachedServices.has(row.service_id)) breached++;
    else if (isUnused && isSensitive(row)) sensitiveUnused++;
    else if (isUnused) unused++;
  }

  const lost = (count: number, f: { max: number; scale: number }): number =>
    Math.round(f.max * (1 - Math.exp(-count / f.scale)) * 10) / 10;
  const off =
    lost(breached, FACTORS.breached) +
    lost(sensitiveUnused, FACTORS.sensitiveUnused) +
    lost(unused, FACTORS.unused) +
    lost(total, FACTORS.footprint);
  return Math.max(0, Math.round(100 - off));
}

/** Throws on database errors: a score without breaches would be too high. */
export async function loadPrivacyScore(userId: string): Promise<number | null> {
  const [rows, deletions, links] = await Promise.all([
    fetchAll<AccountRow>("accounts", (from, to) =>
      supabase
        .from("user_services")
        .select("id, service_id, is_spam, is_account, status, source, last_seen_at, services!inner ( category, domain )")
        .eq("user_id", userId)
        .order("id")
        .range(from, to)
    ),
    fetchAll<{ user_service_id: string }>("deletion requests", (from, to) =>
      supabase.from("deletion_requests").select("user_service_id").eq("user_id", userId).order("id").range(from, to)
    ),
    fetchAll<{ service_id: string; breaches: { id: string } | null }>("breaches", (from, to) =>
      supabase.from("user_breaches").select("service_id, breaches ( id )").eq("user_id", userId).order("id").range(from, to)
    ),
  ]);
  return privacyScore(
    rows,
    new Set(links.filter((l) => l.breaches).map((l) => l.service_id)),
    new Set(deletions.map((d) => d.user_service_id))
  );
}

/** The dashboard's words for a score. */
export function scoreLevel(score: number): "At risk" | "Fair" | "Good" {
  return score < 50 ? "At risk" : score < 75 ? "Fair" : "Good";
}
