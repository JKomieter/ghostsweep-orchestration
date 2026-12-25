import { test } from "node:test";
import assert from "node:assert/strict";
import type { User } from "@supabase/supabase-js";

process.env.SUPABASE_URL = "http://supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
const { countReportBreaches } = await import("../src/report-breaches.ts");
const { buildScanReportHtml } = await import("../src/email.ts");

const user = { email: "sam@example.com", email_confirmed_at: "2026-01-01T00:00:00Z", app_metadata: {} } as unknown as User;

test("the scan email counts every breach of the user's addresses, each once", async (t) => {
  const breach = (name: string) => ({ id: name, name, domain: null, breach_date: "2020-01-01", description: null });
  const rows: Record<string, object[]> = {
    user_breaches: [
      { service_id: "s1", email: "sam@example.com", breaches: breach("Adobe"), services: { name: "Adobe" } },
      { service_id: "s2", email: "sam@example.com", breaches: breach("Adobe"), services: { name: "Behance" } },
    ],
    user_services: [{ service_id: "s1", status: null }, { service_id: "s2", status: null }],
    email_breaches: ["Adobe", "Canva", "Dropbox"].map((n) => ({ email: "sam@example.com", breaches: breach(n) })),
    gmail_accounts: [{ gmail_address: "sam@example.com", last_breach_check_at: "2026-12-25T00:00:00Z", breach_check_failed_at: null }],
  };
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const table = new URL(input instanceof Request ? input.url : input).pathname.split("/").pop()!;
    return new Response(JSON.stringify(rows[table] ?? []), { status: 200, headers: { "content-type": "application/json" } });
  });
  assert.deepEqual(await countReportBreaches("u", user), { breachCount: 3, breachCheck: "ok" });
});

test("a failed lookup doesn't stop the email or read as 0 breaches", async (t) => {
  t.mock.method(console, "error", () => undefined);
  t.mock.method(globalThis, "fetch", async () => new Response('{"message":"down"}', { status: 400 }));
  assert.deepEqual(await countReportBreaches("u", user), { breachCount: 0, breachCheck: "failed" });
});

test("the email shows 0 only when the check ran", () => {
  const shown = (breachCount: number, breachCheck: "ok" | "failed" | "not_checked") => {
    const html = buildScanReportHtml(
      { to: "sam@example.com", userId: "u", firstName: "Sam", privacyScore: 80, totalProfiles: 2, topSites: [], breachCount, breachCheck },
      null
    );
    return /Known Breaches for Your Email Addresses.*?font-weight:700;">([^<]*)</s.exec(html)?.[1];
  };
  assert.equal(shown(3, "ok"), "3");
  assert.equal(shown(3, "failed"), "3");
  assert.equal(shown(0, "ok"), "0");
  assert.equal(shown(0, "failed"), "Couldn't check");
  assert.equal(shown(0, "not_checked"), "Not checked yet");
});
