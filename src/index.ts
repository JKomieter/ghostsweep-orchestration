import './instrumentation.js'
import * as Sentry from "@sentry/node";
import { config } from "dotenv";
config();

import express from "express";
import supabase from "./supabase.js";
import { scanRatelimit, teaserRatelimit } from "./redis.js";
import { ensureReportsDir, normalizeUsername } from "./scanner.js";
import { createWebhookRouter } from "./webhook.js";
import { scheduleScanReportEmail, categorizeSite } from "./email.js";
import { runUserScan, type UserSelector } from "./pipeline.js";
import { loadPrivacyScore } from "./privacy-score.js";
import { countReportBreaches } from "./report-breaches.js";
import { isSensitiveProfile } from "./sensitive-sites.js";
import { createTeaserScan, runTeaserScan } from "./teaser.js";
import { failActiveScans, failStaleScans } from "./stale-scans.js";
import { startWeeklyRescan } from "./weekly-rescan.js";
import {
  generateAndUploadReport,
  readReportGeneratedAt,
  REPORT_BUCKET,
  reportPdfPath,
} from "./report.js";
import type { Request, Response, NextFunction } from "express";

const PORT = parseInt(process.env.PORT ?? "8080", 10);

/** Signed report URLs are re-issued on every GET, so they can be short-lived. */
const REPORT_URL_TTL_SECONDS = 15 * 60;

/** Close teaser progress streams after this long, even if the scan never finishes. */
const SSE_MAX_DURATION_MS = 15 * 60 * 1000;

/**
 * Client IP, derived by Express from X-Forwarded-For. Correct only because
 * `trust proxy` is set to exactly one hop (Caddy), so client-supplied
 * forwarding headers can't spoof it.
 */
function clientIp(req: Request): string {
  return req.ip ?? "unknown";
}

/**
 * Supabase Auth middleware.
 * Validates the Bearer token from the Authorization header against Supabase,
 * attaches the authenticated user to `req.user`, and ensures the caller
 * can only act on their own resources.
 */
async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const authHeader = req.headers.authorization;

  if (!authHeader?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Missing or malformed Authorization header." });
    return;
  }

  const token = authHeader.slice(7);

  const { data, error } = await supabase.auth.getUser(token);

  if (error || !data.user) {
    console.warn("[auth] Invalid token:", error?.message ?? "no user");
    res.status(401).json({ error: "Invalid or expired token." });
    return;
  }

  // Attach user to the request for downstream handlers
  (req as any).user = data.user;

  // Set Sentry user context for error tracking
  if (data.user.email !== undefined) {
    Sentry.setUser({ id: data.user.id, email: data.user.email });
  } else {
    Sentry.setUser({ id: data.user.id });
  }

  // If there's a :userId param, enforce ownership
  const { userId } = req.params;
  if (userId && userId !== data.user.id) {
    res.status(403).json({ error: "You can only scan your own account." });
    return;
  }

  next();
}

/**
 * Send a single consolidated report email for a user after all their selectors
 * have been scanned. Fetches fresh data so the email reflects the full run.
 */
async function sendReportEmail(userId: string, scanKey: string): Promise<void> {
  const { data: authUser } = await supabase.auth.admin.getUserById(userId);
  const email = authUser?.user?.email;
  if (!email) return;

  const meta = authUser.user?.user_metadata;
  const firstName = meta?.first_name ?? meta?.full_name?.split(" ")[0] ?? meta?.name?.split(" ")[0] ?? "there";

  const { data: allProfiles } = await supabase
    .from("shadow_profiles")
    .select("site_name, profile_url")
    .eq("user_id", userId)
    .eq("status", "active")
    .order("last_verified_at", { ascending: false });
  // Adult and dating matches are never named or counted in an email
  const profiles = (allProfiles ?? []).filter((p) => !isSensitiveProfile(p.profile_url));

  const [breaches, privacyScore] = await Promise.all([
    countReportBreaches(userId, authUser.user),
    // Without a score the email leaves that line out
    loadPrivacyScore(userId).catch((err) => {
      console.error("[scan] Could not load the privacy score for the scan email:", err);
      return null;
    }),
  ]);

  scheduleScanReportEmail({
    to: email,
    userId,
    firstName,
    privacyScore,
    totalProfiles: profiles.length,
    ...breaches,
    topSites: profiles.slice(0, 3).map((p) => ({
      siteName: p.site_name,
      category: categorizeSite(p.site_name),
    })),
  }, scanKey);
}

// --- Express server + entry point ---
const app = express();
// Exactly one reverse proxy (Caddy) sits in front of the app.
app.set("trust proxy", 1);
app.use(express.json());

// ── CORS: only allow requests from our frontend origins ──
const ALLOWED_ORIGINS = new Set([
  "http://localhost:3000",
  "https://ghostsweep.com",
  "https://www.ghostsweep.com",
]);

app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Access-Control-Allow-Credentials", "true");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  next();
});

// Ensure reports dir exists once at startup
ensureReportsDir().catch(console.error);

// Health check
app.get("/health", (_req, res) => {
  res.json({ status: "ok", service: "ghostsweep-orchestration" });
});

// Supabase webhook routes
app.use("/webhook", createWebhookRouter());

/**
 * POST /api/scan/teaser
 *
 * Public endpoint (no auth required) for lead generation.
 * Accepts { username, email } and runs a lightweight Maigret scan (top 500).
 * Returns the scan_id immediately; the scan runs in the background.
 * Results are saved to shadow_profiles with is_teaser = true.
 * A teaser report email is sent to the provided email when complete.
 */
app.post("/api/scan/teaser", async (req: Request, res: Response) => {
  const { username, email } = req.body as { username?: string; email?: string };

  if (!username || typeof username !== "string") {
    res.status(400).json({ error: "'username' is required." });
    return;
  }

  try {
    normalizeUsername(username);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Invalid username." });
    return;
  }

  const { success: allowed } = await teaserRatelimit.limit(clientIp(req));
  if (!allowed) {
    res.status(429).json({ error: "Too many free scans. Please try again later." });
    return;
  }

  // Validate email format only when provided
  if (email && (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    res.status(400).json({ error: "Invalid email format." });
    return;
  }

  try {
    // Create the scan row and return immediately
    const scanId = await createTeaserScan(username, email);

    res.status(202).json({
      message: "Teaser scan started.",
      scan_id: scanId,
    });

    // Run the scan pipeline in the background
    setImmediate(async () => {
      try {
        await runTeaserScan(scanId, username, email);    
      } catch (err) {
        Sentry.captureException(err, {
          tags: { endpoint: "teaser" },
          extra: { username, email, scanId },
        });
        console.error(`[teaser] Background scan error:`, err);
      }
    });
  } catch (err) {
    Sentry.captureException(err, {
      tags: { endpoint: "teaser" },
      extra: { username, email },
    });
    console.error(`[teaser] Failed to start scan:`, err);
    res.status(500).json({ error: "Failed to start teaser scan." });
  }
});

/**
 * POST /scan/:userId
 *
 * Trigger a full scan pipeline for a specific user.
 * Fetches all of the user's selectors and processes them sequentially.
 * The scan runs in the background — the endpoint returns immediately.
 */
app.post("/scan/:userId", requireAuth, async (req, res) => {
  const { userId } = req.params as { userId: string };
  const { scan_id: scanId } = req.body as { scan_id?: string };

  if (!userId) {
    res.status(400).json({ error: "Missing userId parameter." });
    return;
  }

  // Fetch all selectors for this user
  const { data: selectors, error } = await supabase
    .from("user_selectors")
    .select("id, user_id, selector_type, selector_value")
    .eq("user_id", userId)
    .order("last_scanned_at", { ascending: true, nullsFirst: true });

  if (error) {
    console.error(`[scan] Error fetching selectors for ${userId}:`, error.message);
    res.status(500).json({ error: "Failed to fetch selectors." });
    return;
  }

  if (!selectors || selectors.length === 0) {
    res.status(404).json({ error: "No selectors found for this user." });
    return;
  }

  const { success: allowed } = await scanRatelimit.limit(userId);
  if (!allowed) {
    res.status(429).json({ error: "Too many scans. Please wait before starting another." });
    return;
  }

  console.log(`[scan] Scan triggered for user ${userId} — ${selectors.length} selector(s).`);

  // Return immediately, process in background
  res.status(202).json({
    message: "Scan started.",
    userId,
    selectors: selectors.length,
  });

  setImmediate(async () => {
    try {
      const { succeeded } = await runUserScan(userId, selectors as UserSelector[], {
        scanId,
        onSelectorError: (selector, err) => {
          Sentry.captureException(err, {
            tags: { selector_type: selector.selector_type },
            extra: { userId, scanId },
          });
        },
      });

      // One consolidated report email, only if at least one selector worked
      if (succeeded > 0) await sendReportEmail(userId, scanId ?? `${userId}:${Date.now()}`);
    } catch (err) {
      Sentry.captureException(err, { extra: { userId, scanId } });
      console.error(`[scan] Fatal error for user ${userId}:`, err);
    }
  });
});

/**
 * GET /api/scan/teaser/:scanId/progress
 *
 * Server-Sent Events (SSE) endpoint for real-time scan progress.
 * The frontend connects after receiving scan_id from POST /api/scan/teaser.
 *
 * Events sent:
 *   data: { progress, status, message, found_count }
 *
 * The stream closes automatically when status is "completed" or "failed".
 */
app.get("/api/scan/teaser/:scanId/progress", async (req: Request, res: Response) => {
  const { scanId } = req.params;

  if (!scanId) {
    res.status(400).json({ error: "Missing scanId parameter." });
    return;
  }

  // Set SSE headers
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  console.log(`[sse] Client connected for scan ${scanId}`);

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(intervalId);
    clearTimeout(timeoutId);
    res.end();
  };

  let lastProgress = -1;
  let lastMessage = "";
  let sentProfileCount = 0;

  const intervalId = setInterval(async () => {
    if (closed) return;
    try {
      const { data, error } = await supabase
        .from("shadow_scans")
        .select("status, progress, message, found_count")
        .eq("id", scanId)
        .single();

      if (error) {
        console.error(`[sse] Error fetching scan ${scanId}:`, error.message);
        res.write(`data: ${JSON.stringify({ error: "Scan not found." })}\n\n`);
        close();
        return;
      }

      // Fetch any new profiles since our last poll
      const { data: allProfiles } = await supabase
        .from("shadow_profiles")
        .select("site_name, profile_url")
        .eq("scan_id", scanId)
        .eq("is_teaser", true)
        .order("last_verified_at", { ascending: true });

      if (closed) return; // client left while we were querying

      const currentProfiles = allProfiles ?? [];
      const newProfiles = currentProfiles.slice(sentProfileCount);

      // Send an event when progress changed OR new profiles arrived
      if (data.progress !== lastProgress || data.message !== lastMessage || newProfiles.length > 0) {
        lastProgress = data.progress;
        lastMessage = data.message;
        sentProfileCount = currentProfiles.length;

        const event: Record<string, unknown> = {
          progress: data.progress,
          status: data.status,
          message: data.message,
          found_count: data.found_count ?? 0,
        };

        // Include only the newly discovered profiles in this event
        if (newProfiles.length > 0) {
          event.new_profiles = newProfiles;
        }

        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }

      // Close the stream when scan is done
      if (data.status === "completed" || data.status === "failed") {
        // Send final event with ALL profiles
        const finalEvent: Record<string, unknown> = {
          progress: data.status === "completed" ? 100 : data.progress,
          status: data.status,
          message: data.message,
          found_count: data.found_count ?? 0,
          profiles: currentProfiles,
        };

        res.write(`data: ${JSON.stringify(finalEvent)}\n\n`);
        close();
        console.log(`[sse] Stream closed for scan ${scanId} (${data.status})`);
      }
    } catch (err) {
      console.error(`[sse] Poll error for scan ${scanId}:`, err);
    }
  }, 2_000); // Poll every 2 seconds

  const timeoutId = setTimeout(() => {
    console.warn(`[sse] Stream for scan ${scanId} hit the ${SSE_MAX_DURATION_MS / 60000} min limit.`);
    close();
  }, SSE_MAX_DURATION_MS);

  // Clean up if the client disconnects
  req.on("close", () => {
    close();
    console.log(`[sse] Client disconnected for scan ${scanId}`);
  });
});

/**
 * GET /api/report/:userId
 *
 * Returns the latest generated report for the user:
 *   { url: string, generatedAt: string }
 *
 * Returns 404 if no report has been generated yet.
 * The caller must be the authenticated owner of the userId.
 */
app.get("/api/report/:userId", requireAuth, async (req: Request, res: Response) => {
  const { userId } = req.params as { userId: string };

  if (!userId) {
    res.status(400).json({ error: "Missing userId parameter." });
    return;
  }

  const storagePath = reportPdfPath(userId);

  // Check the file exists in storage
  const { data: fileList, error: listError } = await supabase.storage
    .from(REPORT_BUCKET)
    .list(userId, { search: "identity-audit.pdf" });

  if (listError) {
    console.error(`[report] Storage list error for user ${userId}:`, listError.message);
    res.status(500).json({ error: "Failed to check report storage." });
    return;
  }

  const file = fileList?.find((f) => f.name === "identity-audit.pdf");

  if (!file) {
    res.status(404).json({ error: "No report found." });
    return;
  }

  // Fresh short-lived signed URL; the client calls this endpoint again when it needs a new one
  const { data: signedData, error: signedError } = await supabase.storage
    .from(REPORT_BUCKET)
    .createSignedUrl(storagePath, REPORT_URL_TTL_SECONDS);

  if (signedError || !signedData?.signedUrl) {
    console.error(`[report] Failed to create signed URL for user ${userId}:`, signedError?.message);
    res.status(500).json({ error: "Failed to generate report URL." });
    return;
  }

  // Completion time comes from the sidecar written at the end of generation;
  // storage timestamps don't change when the PDF is overwritten. Reports made
  // before the sidecar existed fall back to the object's creation time, which
  // is always in the past, so the dashboard never mistakes them for new ones.
  const generatedAt =
    (await readReportGeneratedAt(userId)) ??
    file.created_at ??
    new Date(0).toISOString();

  res.json({
    url: signedData.signedUrl,
    generatedAt,
  });
});

/**
 * POST /api/report/:userId
 *
 * Triggers a background job that:
 *  1. Fetches all report data (inbox accounts, shadow profiles, breaches, assets)
 *     for the user's connected Gmail / Microsoft accounts.
 *  2. Renders a 5-page GhostSweep Identity Audit PDF using PDFKit.
 *  3. Uploads the PDF to Supabase Storage under reports/{userId}/identity-audit.pdf.
 *
 * Returns 202 immediately with a job_id; the PDF URL is available in Storage
 * once the background job completes (typically < 10 s).
 *
 * The caller must be the authenticated owner of the userId.
 */
app.post("/api/report/:userId", requireAuth, async (req: Request, res: Response) => {
  const { userId } = req.params as { userId: string };

  if (!userId) {
    res.status(400).json({ error: "Missing userId parameter." });
    return;
  }

  const jobId = crypto.randomUUID();

  console.log(`[report] PDF report job ${jobId} queued for user ${userId}.`);

  // Respond immediately so the client is not blocked.
  res.status(202).json({
    message: "Report generation started.",
    job_id: jobId,
    storage_path: `reports/${userId}/identity-audit.pdf`,
  });

  // Run the full pipeline in the background.
  setImmediate(async () => {
    try {
      await generateAndUploadReport(userId);
      console.log(`[report] ✅ PDF ready for user ${userId}.`);
    } catch (err) {
      Sentry.captureException(err, {
        tags: { endpoint: "report" },
        extra: { userId, jobId },
      });
      console.error(`[report] ❌ PDF generation failed for user ${userId}:`, err);
    }
  });
});

// Sentry error handler — must be registered after all routes
Sentry.setupExpressErrorHandler(app);

// Scans that died with an earlier process, or in the weekly job, are closed so their users can scan again
void failStaleScans();
setInterval(() => void failStaleScans(), 60 * 60 * 1000).unref();

startWeeklyRescan();

// A deploy stops this process: tell people whose scan was running, rather than leaving it on "scanning"
process.once("SIGTERM", () => {
  void failActiveScans().finally(() => process.exit(0));
});

app.listen(PORT, () => {
  console.log(`[server] Listening on port ${PORT}`);
  console.log(`[server] Endpoints:`);
  console.log(`  POST http://localhost:${PORT}/api/scan/teaser`);
  console.log(`  GET  http://localhost:${PORT}/api/scan/teaser/:scanId/progress  (SSE)`);
  console.log(`  POST http://localhost:${PORT}/scan/:userId`);
  console.log(`  POST http://localhost:${PORT}/api/report/:userId`);
  console.log(`  GET  http://localhost:${PORT}/api/report/:userId`);
  console.log(`  POST http://localhost:${PORT}/webhook/new-user`);
  console.log(`  GET  http://localhost:${PORT}/health`);
});
