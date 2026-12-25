import { test } from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";

process.env.SUPABASE_URL = "http://supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
const { loadPrivacyScore, privacyScore, scoreLevel } = await import("../src/privacy-score.ts");
const { buildScanReportHtml } = await import("../src/email.ts");

const NOW = new Date("2026-12-25T00:00:00Z");
const account = (id: string, over: object = {}) => ({
  id, service_id: `s${id}`, is_spam: false, is_account: true, status: null, source: "gmail",
  last_seen_at: "2026-12-01T00:00:00Z", services: { category: "Gaming", domain: "example.com" }, ...over,
});
const OLD = { last_seen_at: "2023-01-01T00:00:00Z" };
const BANK = { services: { category: "Financial & Payments", domain: "example.com" } };
const score = (rows: ReturnType<typeof account>[], breached: string[] = [], closed: string[] = []) =>
  privacyScore(rows, new Set(breached), new Set(closed), NOW);

test("higher is better: breached and forgotten accounts lower the score", () => {
  assert.equal(score([account("1")]), 100);
  // 30 * (1 - e^(-1/1.5)) = 14.6 off, plus 0.1 for one account
  assert.equal(score([account("1")], ["s1"]), 85);
  const many = Array.from({ length: 20 }, (_, i) => account(String(i), OLD));
  const sensitive = many.map((a) => ({ ...a, ...BANK }));
  assert.ok(score(sensitive)! < score(many)! && score(many)! < 95);
});

test("closed accounts, newsletters and deleted services don't count", () => {
  assert.equal(score([account("1"), account("2")], ["s2"], ["2"]), 100);
  assert.equal(score([account("1"), account("2", { is_spam: true })], ["s2"]), 100);
  assert.equal(score([account("1", { status: "deleted" })], ["s1"]), 100);
});

test("no accounts means no score, not 100", () => {
  assert.equal(score([]), null);
  assert.equal(score([account("1", { is_account: false })]), null);
});

test("a database error is never a score", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response('{"message":"down"}', { status: 400 }));
  await assert.rejects(loadPrivacyScore("u"), /Could not load/);
});

test("the email calls a high score good, and leaves the line out without one", () => {
  const html = (value: number | null) =>
    buildScanReportHtml(
      { to: "sam@example.com", userId: "u", firstName: "Sam", privacyScore: value, totalProfiles: 1, topSites: [], breachCount: 0, breachCheck: "ok" },
      null
    );
  assert.match(html(98), /98\/100 \(Good\)/);
  assert.match(html(20), /20\/100 \(At risk\)/);
  assert.doesNotMatch(html(null), /Privacy Score|\/100/);
  assert.deepEqual([49, 50, 74, 75].map(scoreLevel), ["At risk", "Fair", "Fair", "Good"]);
});

// Scans used to overwrite the saved score with one where higher was worse
test("nothing here reads or writes the saved score", async () => {
  const dir = new URL("../src/", import.meta.url);
  for (const file of await readdir(dir))
    assert.doesNotMatch(await readFile(new URL(file, dir), "utf8"), /user_security_scores/, file);
});
