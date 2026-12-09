// The only way this service sends email (tests/email-no-direct-sends.test.ts fails on anything else).
//
// Same contract as ghostsweep-api's src/email/gate.ts: before every send it asks the database gate,
// public.email_gate() (ghostsweep repo: supabase/migrations/20261213000000_email_gate.sql), which checks
// that the user exists and isn't deleted, their preferences for the category, the suppression list and
// the frequency cap. Non-essential email gets a signed one-click unsubscribe link (same token format as
// the frontend's lib/email/unsubscribe.ts) and List-Unsubscribe / List-Unsubscribe-Post headers.
//
// EMAIL_TRANSPORT=log sends nothing and logs what would have gone out.
import { createHmac } from "node:crypto";
import { Resend } from "resend";
import type { SupabaseClient } from "@supabase/supabase-js";

export type EmailCategory = "essential" | "alert" | "notification" | "digest" | "marketing";
export type EmailContent = { subject: string; html: string; text?: string };

export type GatedEmail = {
  to: string | null | undefined;
  /** The account this email is about. Null only for people without an account (teaser scans). */
  userId: string | null;
  category: EmailCategory;
  type: string;
  dedupeKey?: string;
  from?: string;
  /** Builds the content. Non-essential email gets its unsubscribe page URL and must show it. */
  content: (unsubscribeUrl: string | null) => EmailContent;
};

export type SendResult = { sent: boolean; reason: string | null };
export type Transport = (msg: { from: string; to: string; content: EmailContent; headers: Record<string, string>; idempotencyKey?: string }) => Promise<{ id: string | null }>;

const FRONTEND_URL = "https://ghostsweep.com";
export const FOUNDER_FROM = "Joel from GhostSweep <support@ghostsweep.com>";
export const EMAIL_SETTINGS_URL = `${FRONTEND_URL}/dashboard/settings#email`;

export function maskEmail(email: string | null | undefined): string {
  if (!email) return "(no email)";
  const at = email.lastIndexOf("@");
  return at <= 0 ? "***" : `${email[0]}***${email.slice(at)}`;
}

export function unsubscribeLinks(
  subject: { userId: string } | { email: string },
  secret = process.env.EMAIL_UNSUBSCRIBE_SECRET,
): { pageUrl: string; headers: Record<string, string> } | null {
  if (!secret) return null;
  const id = "userId" in subject ? subject.userId : `e.${Buffer.from(subject.email.trim().toLowerCase(), "utf8").toString("base64url")}`;
  const sig = createHmac("sha256", secret).update(`unsubscribe:${id}`).digest("base64url");
  const t = encodeURIComponent(`${id}.${sig}`);
  return {
    pageUrl: `${FRONTEND_URL}/home/unsubscribe?token=${t}`,
    headers: {
      "List-Unsubscribe": `<${FRONTEND_URL}/api/unsubscribe/one-click?token=${t}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

const resendTransport: Transport = async (msg) => {
  const resend = new Resend(process.env.RESEND_API_KEY);
  const { data, error } = await resend.emails.send(
    { from: msg.from, to: msg.to, subject: msg.content.subject, html: msg.content.html, ...(msg.content.text ? { text: msg.content.text } : {}), headers: msg.headers },
    msg.idempotencyKey ? { idempotencyKey: msg.idempotencyKey } : undefined,
  );
  if (error) throw new Error(`Resend: ${error.message}`);
  return { id: data?.id ?? null };
};

const logTransport: Transport = async (msg) => {
  console.log(`[email:log] would send to ${maskEmail(msg.to)}: ${msg.content.subject}`);
  return { id: null };
};

async function defaultDb(): Promise<SupabaseClient> {
  return (await import("./supabase.js")).default;
}

/** Would the gate allow this category now? Doesn't reserve a send or count towards the cap. */
export async function emailAllowed(userId: string | null, to: string, category: EmailCategory, deps: { db?: SupabaseClient } = {}): Promise<boolean> {
  const db = deps.db ?? (await defaultDb());
  const { data, error } = await db.rpc("email_gate", {
    p_user_id: userId, p_email: to, p_category: category, p_email_type: "check", p_dedupe_key: null, p_claim: false,
  });
  return !error && data?.allowed === true;
}

export async function sendEmail(email: GatedEmail, deps: { db?: SupabaseClient; transport?: Transport } = {}): Promise<SendResult> {
  if (!email.to) return { sent: false, reason: "no_address" };
  const to = email.to;
  const essential = email.category === "essential";
  const links = essential ? null : unsubscribeLinks(email.userId ? { userId: email.userId } : { email: to });
  if (!essential && !links) {
    console.error(`[email] ${email.type}: EMAIL_UNSUBSCRIBE_SECRET is not set; not sending non-essential email`);
    return { sent: false, reason: "no_unsubscribe_secret" };
  }

  const db = deps.db ?? (await defaultDb());
  const transport = deps.transport ?? (process.env.EMAIL_TRANSPORT === "log" ? logTransport : resendTransport);

  const { data: gate, error } = await db.rpc("email_gate", {
    p_user_id: email.userId,
    p_email: to,
    p_category: email.category,
    p_email_type: email.type,
    p_dedupe_key: email.dedupeKey ?? null,
    p_claim: true,
  });
  if (error || !gate) {
    console.error(`[email] ${email.type}: gate failed, not sending:`, error?.message);
    return { sent: false, reason: "gate_error" };
  }
  if (!gate.allowed) {
    console.log(`[email] ${email.type}: not sent to ${maskEmail(to)} (${gate.reason})`);
    return { sent: false, reason: gate.reason };
  }

  try {
    const content = email.content(links?.pageUrl ?? null);
    if (links && ![content.html, content.text].some((b) => !!b && b.includes(links.pageUrl))) {
      throw new Error(`${email.type}: non-essential email without its unsubscribe link`);
    }
    const { id } = await transport({
      from: email.from ?? FOUNDER_FROM,
      to,
      content,
      headers: { "X-Entity-Ref-ID": gate.log_id, ...(links?.headers ?? {}) },
      ...(email.dedupeKey ? { idempotencyKey: email.dedupeKey } : {}),
    });
    await db.rpc("email_gate_finish", { p_log_id: gate.log_id, p_sent: true, p_provider_id: id });
    console.log(`[email] ${email.type}: sent to ${maskEmail(to)}`);
    return { sent: true, reason: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await db.rpc("email_gate_finish", { p_log_id: gate.log_id, p_sent: false, p_error: message });
    console.error(`[email] ${email.type}: send to ${maskEmail(to)} failed: ${message}`);
    return { sent: false, reason: "send_failed" };
  }
}
