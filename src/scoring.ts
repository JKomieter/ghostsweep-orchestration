import { randomUUID } from "node:crypto";
import supabase from "./supabase.js";

/**
 * Extract the domain from a URL string.
 * e.g. "https://twitter.com/johndoe" → "twitter.com"
 */
function extractDomain(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * Cross-reference discovered shadow profile URLs against known breaches.
 *
 * For each shadow profile, extract the domain and check if there's a matching
 * service in user_breaches (via service_id → services.domain).
 * If a match is found, insert a link into shadow_profile_breaches.
 *
 * Returns the number of breach links created.
 */
export async function linkBreaches(userId: string): Promise<number> {
  console.log(`[scoring] Linking breaches for user ${userId}...`);

  // 1. Fetch the user's shadow profiles
  const { data: profiles, error: profileErr } = await supabase
    .from("shadow_profiles")
    .select("id, profile_url")
    .eq("user_id", userId);

  if (profileErr) {
    console.error("[scoring] Error fetching shadow_profiles:", profileErr.message);
    throw profileErr;
  }

  if (!profiles || profiles.length === 0) {
    console.log("[scoring] No shadow profiles to link.");
    return 0;
  }

  // 2. Fetch the user's known breaches with their associated service domain
  const { data: breaches, error: breachErr } = await supabase
    .from("user_breaches")
    .select("id, service_id, services ( domain )")
    .eq("user_id", userId);

  if (breachErr) {
    console.error("[scoring] Error fetching user_breaches:", breachErr.message);
    throw breachErr;
  }

  if (!breaches || breaches.length === 0) {
    console.log("[scoring] No user breaches to cross-reference.");
    return 0;
  }

  // Build a map: domain → breach record(s)
  const domainToBreaches = new Map<string, Array<{ breach_id: string; service_id: string }>>();
  for (const b of breaches) {
    const service = b.services as { domain?: string } | null;
    const domain = service?.domain?.replace(/^www\./, "") ?? "";
    if (!domain) continue;

    if (!domainToBreaches.has(domain)) {
      domainToBreaches.set(domain, []);
    }
    domainToBreaches.get(domain)!.push({
      breach_id: b.id as string,
      service_id: b.service_id as string,
    });
  }

  // 3. Match shadow profiles to breaches by domain
  const links: Array<{
    shadow_profile_id: string;
    breach_id: string;
    user_id: string;
  }> = [];

  for (const profile of profiles) {
    const domain = extractDomain(profile.profile_url as string);
    const matched = domainToBreaches.get(domain);
    if (matched) {
      for (const m of matched) {
        links.push({
          shadow_profile_id: profile.id as string,
          breach_id: m.breach_id,
          user_id: userId,
        });
      }
    }
  }

  if (links.length === 0) {
    console.log("[scoring] No breach-profile matches found.");
    return 0;
  }

  // 4. Insert only the new links. The table has no unique rule on (shadow_profile_id, breach_id), so an
  // upsert on that pair is refused.
  const { data: existing, error: existingErr } = await supabase
    .from("shadow_profile_breaches")
    .select("shadow_profile_id, breach_id")
    .eq("user_id", userId);

  if (existingErr) {
    console.error("[scoring] Error fetching breach links:", existingErr.message);
    throw existingErr;
  }

  const linkKey = (l: { shadow_profile_id: unknown; breach_id: unknown }) => `${l.shadow_profile_id}|${l.breach_id}`;
  const known = new Set((existing ?? []).map(linkKey));
  const newLinks = links.filter((l) => !known.has(linkKey(l)));

  if (newLinks.length === 0) {
    console.log("[scoring] All breach-profile matches are already linked.");
    return 0;
  }

  const { error: insertErr } = await supabase.from("shadow_profile_breaches").insert(
    // The id column has no default
    newLinks.map((l) => ({ id: randomUUID(), ...l }))
  );

  if (insertErr) {
    console.error("[scoring] Error inserting breach links:", insertErr.message);
    throw insertErr;
  }

  console.log(`[scoring] Linked ${newLinks.length} breach-profile matches.`);
  return newLinks.length;
}
