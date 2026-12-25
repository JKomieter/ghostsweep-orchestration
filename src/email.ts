// Identity Shadow emails. Sent only through the email gate (./email-gate.ts).
import { EMAIL_SETTINGS_URL, emailAllowed, sendEmail, unsubscribeLinks } from "./email-gate.js";
import type { BreachCheckState } from "./report-breaches.js";

// ── Light theme ─────────────────────────────────────────────────────

const C = {
  page: "#f4f5f7",
  card: "#ffffff",
  panel: "#f9fafb",
  border: "#e5e7eb",
  heading: "#111827",
  text: "#374151",
  muted: "#6b7280",
  faint: "#9ca3af",
  accent: "#0d9488", // teal readable on white
  brand: "#00f2de", // button fill (black text)
  red: "#dc2626",
  orange: "#ea580c",
  yellow: "#ca8a04",
  green: "#059669",
} as const;

const FONT = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const LOGO_URL = "https://ghostsweep.t3.storage.dev/ghost-svgrepo-com.png";

/** Escape user/scan-provided text before interpolating into HTML. */
function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Shared email shell: page background, white card, logo, signature and footer.
 * `color-scheme: light` asks clients not to auto-invert into dark mode.
 */
function emailShell(opts: { title: string; body: string; footerNote: string; unsubscribeUrl: string | null }): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light" />
    <meta name="supported-color-schemes" content="light" />
    <title>${esc(opts.title)}</title>
    <style>:root { color-scheme: light; supported-color-schemes: light; }</style>
  </head>
  <body style="margin:0;padding:0;background-color:${C.page};color:${C.text};font-family:${FONT};">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:${C.page};padding:40px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0"
            style="max-width:560px;background:${C.card};border:1px solid ${C.border};border-radius:12px;padding:40px;color:${C.text};">

            <!-- Logo -->
            <tr>
              <td style="padding-bottom:32px;">
                <img src="${LOGO_URL}" width="28" height="28" alt="GhostSweep" style="display:block;" />
              </td>
            </tr>

            ${opts.body}

            <!-- Signature -->
            <tr>
              <td style="padding-bottom:32px;font-size:15px;line-height:1.6;">
                <p style="margin:0;">
                  Stay safe,<br />
                  <span style="color:${C.heading};">Joel</span><br />
                  <span style="color:${C.muted};">Founder, GhostSweep</span>
                </p>
              </td>
            </tr>

            <!-- Footer -->
            <tr>
              <td style="border-top:1px solid ${C.border};padding-top:16px;text-align:center;">
                <p style="margin:0;font-size:12px;color:${C.faint};">
                  ${opts.footerNote}
                  <br>
                  ${opts.unsubscribeUrl
                    ? `<a href="${esc(opts.unsubscribeUrl)}" style="color:${C.faint};text-decoration:underline;">Unsubscribe</a>`
                    : `<a href="${EMAIL_SETTINGS_URL}" style="color:${C.faint};text-decoration:underline;">Email settings</a>`}
                </p>
              </td>
            </tr>

          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function headline(text: string): string {
  return `
            <tr>
              <td style="padding-bottom:24px;">
                <h1 style="margin:0;font-size:22px;font-weight:700;color:${C.heading};line-height:1.3;">${text}</h1>
              </td>
            </tr>`;
}

function section(content: string): string {
  return `
            <tr>
              <td style="padding-bottom:28px;">${content}</td>
            </tr>`;
}

function sectionTitle(text: string): string {
  return `<h2 style="margin:0 0 16px;font-size:18px;font-weight:600;color:${C.heading};">${text}</h2>`;
}

function panel(content: string): string {
  return `<div style="background:${C.panel};border:1px solid ${C.border};border-radius:10px;padding:24px;">${content}</div>`;
}

function callout(color: string, content: string): string {
  return `<div style="background:${C.panel};border:1px solid ${C.border};border-left:4px solid ${color};border-radius:8px;padding:16px;font-size:14px;line-height:1.6;">${content}</div>`;
}

function ctaButton(href: string, label: string): string {
  return `
            <tr>
              <td align="center" style="padding-bottom:32px;">
                <a href="${href}" style="background:${C.brand};color:#000000;padding:14px 28px;text-decoration:none;border-radius:8px;font-weight:700;font-size:15px;display:inline-block;">${label}</a>
              </td>
            </tr>`;
}

/** Three-column table with header row; `rows` are already-escaped cell triples. */
function dataTable(headers: [string, string, string], rows: Array<[string, string, string]>, statusColor: string): string {
  const th = (h: string) =>
    `<th style="padding:10px 12px;font-size:12px;font-weight:600;color:${C.muted};text-align:left;text-transform:uppercase;letter-spacing:0.5px;border-bottom:1px solid ${C.border};">${h}</th>`;
  const body = rows
    .map(
      ([a, b, c]) => `
                    <tr>
                      <td style="padding:10px 12px;font-size:14px;color:${C.heading};border-bottom:1px solid ${C.border};">${a}</td>
                      <td style="padding:10px 12px;font-size:14px;color:${C.muted};border-bottom:1px solid ${C.border};">${b}</td>
                      <td style="padding:10px 12px;font-size:14px;color:${statusColor};border-bottom:1px solid ${C.border};">${c}</td>
                    </tr>`
    )
    .join("");

  return `<div style="border:1px solid ${C.border};border-radius:10px;overflow:hidden;">
                  <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
                    <tr style="background:${C.panel};">${headers.map(th).join("")}</tr>
                    ${body}
                  </table>
                </div>`;
}

/** Label/value rows inside a summary panel. */
function summaryRows(rows: Array<{ label: string; value: string }>): string {
  return `<table width="100%" cellpadding="0" cellspacing="0">${rows
    .map(
      (r, i) => `
                    <tr>
                      <td style="padding-bottom:${i === rows.length - 1 ? 0 : 14}px;font-size:14px;color:${C.text};line-height:1.6;">
                        <strong style="color:${C.heading};">${r.label}:</strong> ${r.value}
                      </td>
                    </tr>`
    )
    .join("")}</table>`;
}

// ── Scan Report Email (after an on-demand scan) ─────────────────────

/**
 * Data needed to populate the scan report email.
 */
export interface ScanReportEmailData {
  to: string;
  userId: string;
  firstName: string;
  score: number;
  totalProfiles: number;
  /** Distinct breaches for the user's email addresses, as the dashboard counts them */
  breachCount: number;
  /** Whether that check ran, so 0 is only shown when it did */
  breachCheck: BreachCheckState;
  /** Top 3 discovered sites to show as teaser rows */
  topSites: Array<{
    siteName: string;
    category: string;
  }>;
}

/**
 * Categorize a site by its tags or name into a human-readable type.
 */
export function categorizeSite(siteName: string, tags: string[] = []): string {
  const name = siteName.toLowerCase();
  const allTags = tags.map((t) => t.toLowerCase());

  if (allTags.includes("trading") || allTags.includes("crypto") || name.includes("opensea") || name.includes("trading"))
    return "Financial / Crypto";
  if (allTags.includes("shopping") || name.includes("mercado") || name.includes("shop"))
    return "E-Commerce";
  if (allTags.includes("video") || name.includes("youtube") || name.includes("tiktok"))
    return "Video / Social";
  if (allTags.includes("photo") || name.includes("instagram") || name.includes("picuki") || name.includes("picsart"))
    return "Photo / Social";
  if (allTags.includes("networking") || name.includes("facebook") || name.includes("hi5"))
    return "Social Network";
  if (allTags.includes("gaming") || name.includes("roblox"))
    return "Gaming";
  if (allTags.includes("tech") || name.includes("kaggle") || name.includes("hashnode") || name.includes("github"))
    return "Tech / Developer";
  if (allTags.includes("forum") || allTags.includes("wiki"))
    return "Forum / Community";
  if (allTags.includes("art") || name.includes("behance") || name.includes("artstation"))
    return "Creative / Portfolio";
  if (allTags.includes("business") || name.includes("academia"))
    return "Professional";
  return "Online Platform";
}

/**
 * Get the risk level label and color based on score.
 */
function getRiskLevel(score: number): { label: string; emoji: string; color: string } {
  if (score >= 70) return { label: "Critical Risk", emoji: "🔴", color: C.red };
  if (score >= 40) return { label: "High Risk", emoji: "🟠", color: C.orange };
  if (score >= 20) return { label: "Moderate Risk", emoji: "🟡", color: C.yellow };
  return { label: "Low Risk", emoji: "🟢", color: C.green };
}

/** 0 is only shown when every address was checked. */
function breachSummary(count: number, check: BreachCheckState): { text: string; color: string } {
  if (count > 0) return { text: String(count), color: C.red };
  if (check === "failed") return { text: "Couldn't check", color: C.orange };
  if (check === "not_checked") return { text: "Not checked yet", color: C.orange };
  return { text: "0", color: C.green };
}

/**
 * Build the scan report HTML email.
 */
export function buildScanReportHtml(data: ScanReportEmailData, promo: { unsubscribeUrl: string } | null): string {
  const risk = getRiskLevel(data.score);
  const breaches = breachSummary(data.breachCount, data.breachCheck);

  const body = [
    headline("Your Identity Discovery Report is Ready"),
    `
            <tr>
              <td style="padding-bottom:24px;font-size:15px;line-height:1.6;">
                <p style="margin:0 0 16px;">Hello <strong style="color:${C.heading};">${esc(data.firstName)}</strong>,</p>
                <p style="margin:0 0 16px;">
                  We've finished searching public websites for profiles that use your usernames. These are <strong style="color:${C.heading};">possible matches</strong>: someone else can have the same username, so check each one before you act on it.
                </p>
              </td>
            </tr>`,
    section(
      panel(
        sectionTitle("📊 Scan Summary") +
          summaryRows([
            {
              label: "Identity Security Score",
              value: `<span style="color:${risk.color};font-weight:700;">${data.score}/100 (${risk.emoji} ${risk.label})</span>`,
            },
            { label: "Possible Matches", value: `<span style="color:${C.accent};font-weight:700;">${data.totalProfiles}</span>` },
            {
              label: "Known Breaches for Your Email Addresses",
              value: `<span style="color:${breaches.color};font-weight:700;">${breaches.text}</span>`,
            },
          ])
      )
    ),
    data.topSites.length > 0
      ? section(
          sectionTitle("Profiles Using Your Username") +
            dataTable(
              ["Platform", "Type", "Status"],
              data.topSites.map((s) => [esc(s.siteName), esc(s.category), "Possible match"]),
              C.orange
            )
        )
      : "",
    section(
      callout(
        C.red,
        `<strong style="color:${C.red};">Why is this a risk?</strong> Old accounts often keep your personal details and a password you may have used elsewhere. If one of these is yours and you don't use it, close it.`
      )
    ),
    section(
      panel(
        sectionTitle("🔓 Unlock Your Full Report") +
          `<p style="margin:0;font-size:14px;line-height:1.6;">
                    To see the full list of sites, view your unredacted data, and trigger <strong style="color:${C.accent};">automated deletion requests</strong>, upgrade to your command center.
                  </p>`
      )
    ),
    // The price pitch is marketing: only for users the gate would send marketing to
    promo
      ? ctaButton("https://ghostsweep.com/dashboard", "🛡️ SECURE MY IDENTITY — FROM $7.41/MO")
      : ctaButton("https://ghostsweep.com/dashboard", "SEE MY FULL REPORT"),
  ].join("");

  return emailShell({
    title: "Your Identity Discovery Report",
    body,
    footerNote: "You're receiving this because you ran an identity scan on GhostSweep.",
    unsubscribeUrl: promo?.unsubscribeUrl ?? null,
  });
}

/**
 * Send the scan report (essential: the result of a scan the user started), through the email gate.
 */
export async function sendScanReportEmail(data: ScanReportEmailData, scanKey: string): Promise<void> {
  const links = (await emailAllowed(data.userId, data.to, "marketing")) ? unsubscribeLinks({ userId: data.userId }) : null;
  await sendEmail({
    to: data.to,
    userId: data.userId,
    category: "essential",
    type: "identity-scan-report",
    dedupeKey: `identity-scan-report:${scanKey}`,
    content: () => ({
      subject: `🔍 ${data.firstName}, your Identity Discovery Report is ready`,
      html: buildScanReportHtml(data, links ? { unsubscribeUrl: links.pageUrl } : null),
    }),
  });
}

/**
 * Schedule a scan report email to be sent after a delay (default: 2 minutes).
 */
export function scheduleScanReportEmail(
  data: ScanReportEmailData,
  scanKey: string,
  delayMs = 2 * 60 * 1000
): void {
  setTimeout(async () => {
    try {
      await sendScanReportEmail(data, scanKey);
    } catch (err) {
      console.error("[email] Scheduled scan report failed:", err);
    }
  }, delayMs);
}

// The weekly public profile report was merged into the weekly digest (ghostsweep-api
// scripts/weekly-digest.ts), which reports new profiles from shadow_profiles.created_at.

// ── Teaser Report Email ────────────────────────────────────────────

/**
 * Data needed to populate the teaser scan report email (for unauthenticated leads).
 */
export interface TeaserReportEmailData {
  to: string;
  username: string;
  totalProfiles: number;
  topSites: Array<{
    siteName: string;
    category: string;
  }>;
}

/**
 * Build the teaser scan report HTML email.
 * Shows a limited preview of findings to drive signups.
 */
function buildTeaserReportHtml(data: TeaserReportEmailData, unsubscribeUrl: string): string {
  const hiddenCount = Math.max(0, data.totalProfiles - data.topSites.length);
  const username = esc(data.username);

  const body = [
    headline(`🔍 We Found ${data.totalProfiles} Public Profile${data.totalProfiles !== 1 ? "s" : ""} Using "${username}"`),
    `
            <tr>
              <td style="padding-bottom:24px;font-size:15px;line-height:1.6;">
                <p style="margin:0 0 16px;">
                  We just scanned the <strong style="color:${C.heading};">top 500 platforms</strong> on the internet for the username <strong style="color:${C.accent};">"${username}"</strong> — and here's what we found.
                </p>
                <p style="margin:0 0 16px;">
                  These are <strong style="color:${C.heading};">possible matches</strong>: someone else can have the same username, so check which ones are yours.
                </p>
              </td>
            </tr>`,
    section(
      panel(
        sectionTitle("📊 Scan Summary") +
          summaryRows([
            { label: "Username Scanned", value: `<span style="color:${C.accent};font-weight:700;">${username}</span>` },
            { label: "Sites Checked", value: `<span style="color:${C.heading};font-weight:700;">500</span>` },
            { label: "Possible Matches", value: `<span style="color:${C.red};font-weight:700;">${data.totalProfiles}</span>` },
          ])
      )
    ),
    section(
      sectionTitle("⚠️ Sample Discoveries") +
        dataTable(
          ["Platform", "Category", "Status"],
          data.topSites.map((s) => [esc(s.siteName), esc(s.category), "Possible match"]),
          C.orange
        ) +
        (hiddenCount > 0
          ? `<p style="margin:12px 0 0;font-size:13px;color:${C.muted};text-align:center;">
                  + <strong style="color:${C.orange};">${hiddenCount} more</strong> hidden. Sign up to see the full report.
                </p>`
          : "")
    ),
    section(
      callout(
        C.red,
        `<strong style="color:${C.red};">Why should you care?</strong> Old accounts often keep your personal details and a password you may have used elsewhere. If one of these is yours and you don't use it, close it.`
      )
    ),
    section(
      panel(
        sectionTitle("🛡️ Take Control of Your Digital Shadow") +
          `<p style="margin:0;font-size:14px;line-height:1.6;">
                    Sign up for GhostSweep to get the <strong style="color:${C.accent};">full deep scan</strong> across 3,000+ sites, see your complete vulnerability score, uncover data breach links, and send <strong style="color:${C.accent};">automated deletion requests</strong>.
                  </p>`
      )
    ),
    ctaButton("https://ghostsweep.com/signup", "🔓 GET MY FULL REPORT — FREE TRIAL"),
  ].join("");

  return emailShell({
    title: "Your Free Identity Scan Results",
    body,
    footerNote: "You're receiving this because you requested a free identity scan on GhostSweep.",
    unsubscribeUrl,
  });
}

/**
 * Send the teaser scan results to the address the visitor gave. A notification to someone who may not
 * have an account: the gate checks the suppression list (and that person's settings if they do have an
 * account) and caps how often any address can be emailed, so the form can't be used to flood someone.
 */
export async function sendTeaserReportEmail(data: TeaserReportEmailData, scanId: string): Promise<void> {
  await sendEmail({
    to: data.to,
    userId: null,
    category: "notification",
    type: "identity-teaser-report",
    dedupeKey: `identity-teaser:${scanId}`,
    content: (unsubscribeUrl) => ({
      subject: `🔍 We found ${data.totalProfiles} public profile${data.totalProfiles !== 1 ? "s" : ""} using "${data.username}"`,
      html: buildTeaserReportHtml(data, unsubscribeUrl!),
    }),
  });
}
