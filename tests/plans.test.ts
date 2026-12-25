import { test } from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ??= "http://127.0.0.1:9";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test";
const { resolvePlan, PAID_PLANS } = await import("../src/plans.ts");

const now = new Date("2026-12-25T12:00:00Z");
const fullScan = (current_plan: string | null, renews_at: string | null) => PAID_PLANS.has(resolvePlan({ current_plan, renews_at }, now));

test("Pro gets the full scan until it lapses, monthly or annual", () => {
  assert.equal(fullScan("pro", "2027-01-10T00:00:00Z"), true);
  assert.equal(fullScan("pro", "2027-12-20T00:00:00Z"), true);
  assert.equal(fullScan("sentinel", "2027-12-20T00:00:00Z"), true);
  assert.equal(fullScan("pro", "2026-04-01T00:00:00Z"), false);
  assert.equal(fullScan("pro", null), false);
});

test("Buster never lapses; free and missing rows get the short scan", () => {
  assert.equal(fullScan("buster", "2026-10-01T00:00:00Z"), true);
  assert.equal(fullScan("free", null), false);
  assert.equal(resolvePlan(null, now), "free");
});
