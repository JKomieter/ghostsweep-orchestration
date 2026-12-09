// The gate wrapper, with a fake database and transport: nothing here can send a real email.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { SupabaseClient } from "@supabase/supabase-js";
import { sendEmail, emailAllowed, unsubscribeLinks, type Transport } from "../src/email-gate.ts";

process.env.EMAIL_UNSUBSCRIBE_SECRET = "test-secret";
process.env.EMAIL_TRANSPORT = "log";
delete process.env.RESEND_API_KEY;

type Call = { fn: string; args: Record<string, unknown> };

function fakeDb(gate: { allowed: boolean; reason: string | null } | null) {
  const calls: Call[] = [];
  const db = {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      if (fn === "email_gate") return gate ? { data: { ...gate, log_id: "log-1" }, error: null } : { data: null, error: { message: "down" } };
      return { data: null, error: null };
    },
  } as unknown as SupabaseClient;
  return { db, calls };
}

function fakeTransport() {
  const sent: Parameters<Transport>[0][] = [];
  const transport: Transport = async (msg) => {
    sent.push(msg);
    return { id: "provider-1" };
  };
  return { transport, sent };
}

const withLink = (url: string | null) => ({ subject: "Hi", html: `<a href="${url}">Unsubscribe</a>` });

test("blocked by the gate (unsubscribed, deleted, capped): nothing is sent", async () => {
  for (const reason of ["unsubscribed", "user_deleted", "frequency_cap", "suppressed"]) {
    const { db } = fakeDb({ allowed: false, reason });
    const { transport, sent } = fakeTransport();
    const r = await sendEmail({ to: "a@example.com", userId: "u1", category: "notification", type: "t", content: withLink }, { db, transport });
    assert.deepEqual(r, { sent: false, reason });
    assert.equal(sent.length, 0);
  }
});

test("gate error fails closed", async () => {
  const { db } = fakeDb(null);
  const { transport, sent } = fakeTransport();
  const r = await sendEmail({ to: "a@example.com", userId: "u1", category: "essential", type: "t", content: () => ({ subject: "s", html: "h" }) }, { db, transport });
  assert.equal(r.reason, "gate_error");
  assert.equal(sent.length, 0);
});

test("essential email sends without unsubscribe headers", async () => {
  const { db, calls } = fakeDb({ allowed: true, reason: null });
  const { transport, sent } = fakeTransport();
  const r = await sendEmail({ to: "a@example.com", userId: "u1", category: "essential", type: "scan_report", dedupeKey: "k1", content: () => ({ subject: "s", html: "h" }) }, { db, transport });
  assert.equal(r.sent, true);
  assert.equal(sent[0]?.headers["List-Unsubscribe"], undefined);
  assert.equal(sent[0]?.idempotencyKey, "k1");
  assert.deepEqual(calls.map((c) => c.fn), ["email_gate", "email_gate_finish"]);
  assert.equal(calls[0]?.args.p_claim, true);
  assert.equal(calls[1]?.args.p_sent, true);
});

test("non-essential email carries one-click unsubscribe headers", async () => {
  const { db } = fakeDb({ allowed: true, reason: null });
  const { transport, sent } = fakeTransport();
  await sendEmail({ to: "a@example.com", userId: "u1", category: "notification", type: "t", content: withLink }, { db, transport });
  assert.match(sent[0]?.headers["List-Unsubscribe"] ?? "", /^<https:\/\/ghostsweep\.com\/api\/unsubscribe\/one-click\?token=u1\./);
  assert.equal(sent[0]?.headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
});

test("non-essential email without its unsubscribe link is not sent, and frees the slot", async () => {
  const { db, calls } = fakeDb({ allowed: true, reason: null });
  const { transport, sent } = fakeTransport();
  const r = await sendEmail({ to: "a@example.com", userId: "u1", category: "marketing", type: "t", content: () => ({ subject: "s", html: "no link" }) }, { db, transport });
  assert.equal(r.reason, "send_failed");
  assert.equal(sent.length, 0);
  assert.equal(calls.at(-1)?.args.p_sent, false);
});

test("non-essential email is refused when the signing secret is missing", async () => {
  const saved = process.env.EMAIL_UNSUBSCRIBE_SECRET;
  delete process.env.EMAIL_UNSUBSCRIBE_SECRET;
  try {
    const { db, calls } = fakeDb({ allowed: true, reason: null });
    const { transport, sent } = fakeTransport();
    const r = await sendEmail({ to: "a@example.com", userId: "u1", category: "notification", type: "t", content: withLink }, { db, transport });
    assert.equal(r.reason, "no_unsubscribe_secret");
    assert.equal(sent.length + calls.length, 0);
  } finally {
    process.env.EMAIL_UNSUBSCRIBE_SECRET = saved;
  }
});

test("emailAllowed only checks: it never claims a slot", async () => {
  const { db, calls } = fakeDb({ allowed: true, reason: null });
  assert.equal(await emailAllowed("u1", "a@example.com", "marketing", { db }), true);
  assert.equal(calls[0]?.args.p_claim, false);
});

test("unsubscribe tokens match the frontend's format", () => {
  const links = unsubscribeLinks({ email: " A@Example.com " }, "s");
  const token = decodeURIComponent(new URL(links!.pageUrl).searchParams.get("token")!);
  assert.match(token, /^e\.YUBleGFtcGxlLmNvbQ\.[A-Za-z0-9_-]+$/);
  assert.equal(unsubscribeLinks({ userId: "u1" }, ""), null);
});
