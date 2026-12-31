// The weekly job went through every user in sign-up order until GitHub cut it off, so most Pro users were
// never re-scanned and whoever was being scanned stayed on "scanning", which also blocked new scans.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

process.env.SUPABASE_URL ??= "http://localhost:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-key";
const { buildWeeklyQueue, weeklyUsers } = await import("../src/weekly-queue.ts");
const { failStaleScans, trackScan, failActiveScans } = await import("../src/stale-scans.ts");

const NOW = Date.parse("2027-01-04T06:00:00Z");
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const sel = (user_id: string, id: string, last_scanned_at: string | null, selector_type = "username") => ({ id, user_id, selector_type, selector_value: id, last_scanned_at });
const read = (p: string) => readFile(new URL(`../${p}`, import.meta.url), "utf8");

test("only current Pro plans get the weekly re-scan", () => {
  const later = "2027-06-01T00:00:00Z";
  const rows = [
    { user_id: "pro", current_plan: "pro", renews_at: later },
    { user_id: "lapsed", current_plan: "pro", renews_at: "2026-12-01T00:00:00Z" },
    { user_id: "buster", current_plan: "buster", renews_at: null },
    { user_id: "free", current_plan: "free", renews_at: null },
  ];
  assert.deepEqual([...weeklyUsers(rows, new Date(NOW))], ["pro"]);
});

test("whoever has waited longest goes first, and recent scans and phones are skipped", () => {
  const queue = buildWeeklyQueue(
    [sel("a", "a1", daysAgo(8)), sel("b", "b1", null), sel("c", "c1", daysAgo(30)), sel("d", "d1", daysAgo(2)), sel("c", "c2", null, "phone"), sel("x", "x1", null)],
    new Set(["a", "b", "c", "d"]),
    NOW
  );
  assert.deepEqual(queue.map((q) => q.userId), ["b", "c", "a"]);
  assert.deepEqual(queue[1]!.selectors.map((s) => s.id), ["c1"]);
});

test("a username that never finishes doesn't keep its owner at the front", () => {
  const queue = buildWeeklyQueue([sel("a", "stuck", null), sel("a", "ok", daysAgo(7)), sel("b", "b1", daysAgo(14))], new Set(["a", "b"]), NOW);
  assert.deepEqual(queue.map((q) => q.userId), ["b", "a"]);
});

test("the weekly job stops by itself before GitHub's limit", async () => {
  const [job, yml] = await Promise.all([read("src/scan-all.ts"), read(".github/workflows/weekly-scan.yml")]);
  const budget = Number(/SCAN_BUDGET_MINUTES: "?(\d+)/.exec(yml)?.[1]);
  const limit = Number(/timeout-minutes: (\d+)/.exec(yml)?.[1]);
  // One deep check can run for 30 minutes after the budget is spent, plus time to install
  assert.ok(budget > 0 && budget + 35 <= limit, `${budget} + 35 must fit in ${limit}`);
  assert.match(job, /stopEarly: outOfTime/);
});

/** Answers Supabase's requests and records them. */
async function withFetch(run: (calls: { url: URL; body: Record<string, unknown> }[]) => Promise<void>) {
  const real = globalThis.fetch;
  const calls: { url: URL; body: Record<string, unknown> }[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: new URL(String(input)), body: JSON.parse(String(init?.body ?? "{}")) });
    return new Response(JSON.stringify([{ id: "dead" }]), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    await run(calls);
  } finally {
    globalThis.fetch = real;
  }
}

test("only unfinished scans older than 12 hours are marked as failed", async () => {
  await withFetch(async (calls) => {
    assert.equal(await failStaleScans(NOW), 1);
    const { url, body } = calls[0]!;
    assert.equal(url.searchParams.get("created_at"), "lt.2027-01-03T18:00:00.000Z");
    assert.equal(url.searchParams.get("status"), "in.(starting,scanning,processing)");
    assert.equal(body.status, "failed");
  });
});

test("a shutdown marks only the scans still running here", async () => {
  await withFetch(async (calls) => {
    await trackScan("finished", async () => undefined);
    let finish = () => {};
    const running = trackScan("running", () => new Promise<void>((r) => (finish = r)));
    await failActiveScans();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url.searchParams.get("id"), "in.(running)");
    finish();
    await running;
    await failActiveScans();
    assert.equal(calls.length, 1);
  });
});

test("Maigret loads the certificate list once, on the server and in the weekly job", async () => {
  const [script, scanner, docker] = await Promise.all([read("scripts/maigret_fast.py"), read("src/scanner.ts"), read("Dockerfile")]);
  assert.match(script, /ssl\.create_default_context = shared_default_context/);
  assert.match(scanner, /run\("python3", \[\s*MAIGRET_SCRIPT, sanitized/);
  assert.match(docker, /COPY scripts \.\/scripts/);
});

test("the weekly job only asks the database for plans it knows", async () => {
  // The plan column is an enum of free, buster and pro. Any other value makes the query, and the job, fail.
  const src = await read("src/scan-all.ts");
  assert.match(src, /\.eq\("current_plan", "pro"\)/);
  assert.doesNotMatch(src, /\.in\("current_plan"/);
});
