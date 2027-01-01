/**
 * The on-demand scan pipeline, shared by POST /scan/:userId and the
 * new-user webhook.
 *
 *   plan: pro / buster → Maigret on all sites (3,000+), otherwise top 500
 *   for each selector:
 *     username / email → Maigret → verify → shadow_profiles
 *     email            → also breach lookup by email
 *     phone            → breach lookup by phone
 *   then: link breaches → found_count → completed
 */
import * as Sentry from "@sentry/node";
import supabase from "./supabase.js";
import { trackScan } from "./stale-scans.js";
import { executeMaigretScan, extractEmailPrefix, type MaigretScanOptions } from "./scanner.js";
import { getScanOptions } from "./plans.js";
import {
  mapClaimedProfiles,
  upsertShadowProfiles,
  updateSelectorTimestamp,
  lookupBreachesByEmail,
  lookupBreachesByPhone,
} from "./ingestion.js";
import { linkBreaches } from "./scoring.js";
import { verifyProfiles, buildIdentity, type UserIdentity } from "./verification.js";
import {
  markScanStarted,
  updateScanStep,
  markScanFailed,
  updateScanFoundCount,
  type ScanStep,
  type SelectorPosition,
} from "./scan-progress.js";

/** A row from user_selectors (or an equivalent built in memory). */
export interface UserSelector {
  id?: string;
  user_id: string;
  selector_type: string;
  selector_value: string;
}

export interface ScanOutcome {
  succeeded: number;
  failed: number;
}

/** Fetch the user's identity (name, email) used to verify profile pages. */
export async function loadIdentity(userId: string): Promise<UserIdentity> {
  const { data } = await supabase.auth.admin.getUserById(userId);
  const email = data?.user?.email;
  const prefix = email ? extractEmailPrefix(email) : "";
  return buildIdentity(prefix, email, data?.user?.user_metadata);
}

/** What the user reads when a scan fails. The real error (commands, file paths) stays in the logs and Sentry. */
export function scanFailureMessage(err: unknown): string {
  const timedOut = (err as { killed?: boolean } | null)?.killed === true;
  return timedOut ? "it took too long. Please run it again." : "something went wrong on our side. Please run it again.";
}

/** Create a shadow_scans row for a user-owned scan. Returns undefined on failure. */
export async function createScanRow(userId: string): Promise<string | undefined> {
  const { data, error } = await supabase
    .from("shadow_scans")
    .insert({ user_id: userId, status: "starting" })
    .select("id")
    .single();

  if (error) {
    console.warn(`[pipeline] Could not create shadow_scans row for ${userId}:`, error.message);
    return undefined;
  }
  return data.id as string;
}

/** Progress message while Maigret runs, matching how many sites are checked. */
export function maigretStepMessage(options: MaigretScanOptions): string {
  return options.allSites
    ? "Deep scan: checking 3,000+ sites for your accounts…"
    : "Scanning 500 sites for your accounts…";
}

/** Maigret → verify → store, for one username. */
async function scanUsername(
  username: string,
  selector: UserSelector,
  ctx: SelectorContext
): Promise<void> {
  const { identity, step, scanId, scanOptions } = ctx;
  await step("maigret_scan", maigretStepMessage(scanOptions));
  const results = await executeMaigretScan(username, scanOptions);
  await step("verification");
  const verified = await verifyProfiles(results, identity, username);
  const records = mapClaimedProfiles(selector.user_id, verified, scanId, selector.id);
  await step("ingestion");
  await upsertShadowProfiles(records);
}

interface SelectorContext {
  identity: UserIdentity;
  scanOptions: MaigretScanOptions;
  step: (s: ScanStep, message?: string) => Promise<void>;
  scanId?: string | undefined;
}

/** Run one selector through the pipeline. */
async function processSelector(
  selector: UserSelector,
  identity: UserIdentity,
  scanOptions: MaigretScanOptions,
  scanId?: string,
  position?: SelectorPosition
): Promise<void> {
  const { selector_type: type, selector_value: value, user_id: userId } = selector;
  const step = async (s: ScanStep, message?: string) => {
    if (scanId) await updateScanStep(scanId, s, position, message);
  };
  const ctx: SelectorContext = { identity, scanOptions, step, scanId };

  console.log(`[pipeline] Processing ${type} selector "${value}" (user ${userId})`);

  switch (type) {
    case "email":
      await scanUsername(extractEmailPrefix(value), selector, ctx);
      await step("breach_lookup");
      await lookupBreachesByEmail(userId, value);
      break;

    case "phone":
      await step("breach_lookup");
      await lookupBreachesByPhone(userId, value);
      break;

    case "username":
      await scanUsername(value, selector, ctx);
      break;

    default:
      console.warn(`[pipeline] Unknown selector type "${type}"; treating it as a username.`);
      await scanUsername(value, selector, ctx);
  }

  if (selector.id) await updateSelectorTimestamp(selector.id);
}

/**
 * Scan every selector for one user, then finish the scan row.
 *
 * Each selector fails independently. The scan is marked "failed" only if every
 * selector failed; otherwise it is "completed" with whatever was found.
 * Never throws for selector errors; reports them through `onSelectorError`.
 * Any other error marks the scan "failed" before it is thrown: the user can't start a new scan while one is
 * unfinished.
 */
export function runUserScan(userId: string, selectors: UserSelector[], opts: UserScanOptions = {}): Promise<ScanOutcome> {
  return trackScan(opts.scanId, async () => {
    try {
      return await scanSelectors(userId, selectors, opts);
    } catch (err) {
      if (opts.scanId) await markScanFailed(opts.scanId, scanFailureMessage(err));
      throw err;
    }
  });
}

interface UserScanOptions {
  scanId?: string | undefined;
  onSelectorError?: ((selector: UserSelector, err: unknown) => void) | undefined;
  /** A scan the user isn't waiting for (weekly-rescan.ts) */
  background?: boolean | undefined;
  /** Checked before each selector: true finishes the scan with what it has so far */
  stopEarly?: (() => boolean) | undefined;
}

async function scanSelectors(userId: string, selectors: UserSelector[], opts: UserScanOptions): Promise<ScanOutcome> {
  const { scanId } = opts;
  if (scanId) await markScanStarted(scanId);

  const [identity, planOptions] = await Promise.all([loadIdentity(userId), getScanOptions(userId)]);
  const scanOptions = opts.background ? { ...planOptions, background: true } : planOptions;
  let succeeded = 0;
  let lastError: unknown;

  let attempted = 0;
  for (const [index, selector] of selectors.entries()) {
    if (index > 0 && opts.stopEarly?.()) break;
    attempted++;
    try {
      await processSelector(selector, identity, scanOptions, scanId, {
        index,
        total: selectors.length,
      });
      succeeded++;
    } catch (err) {
      lastError = err;
      console.error(`[pipeline] Selector "${selector.selector_value}" failed:`, err);
      opts.onSelectorError?.(selector, err);
    }
  }

  const failed = attempted - succeeded;

  if (succeeded === 0 && selectors.length > 0) {
    if (scanId) await markScanFailed(scanId, scanFailureMessage(lastError));
    return { succeeded, failed };
  }

  if (scanId) await updateScanStep(scanId, "scoring");
  try {
    await linkBreaches(userId);
  } catch (err) {
    // The profiles are saved and the next scan links them, so this alone doesn't fail the scan
    Sentry.captureException(err, { tags: { step: "link-breaches" }, extra: { userId, scanId } });
    console.error(`[pipeline] Breach links failed for user ${userId}:`, err);
  }

  if (scanId) {
    const { count } = await supabase
      .from("shadow_profiles")
      .select("*", { count: "exact", head: true })
      .eq("user_id", userId);
    await updateScanFoundCount(scanId, count ?? 0);
    await updateScanStep(scanId, "completed");
  }

  console.log(`[pipeline] ✅ User ${userId}: ${succeeded}/${selectors.length} selector(s) ok.`);
  return { succeeded, failed };
}
