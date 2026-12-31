// The weekly job went through every user in sign-up order until GitHub cut it off, so most Pro users were
// never re-scanned and whoever was being scanned stayed on "scanning", which also blocked new scans.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.SUPABASE_URL ??= "http://localhost:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-key";
const { buildWeeklyQueue, weeklyUsers } = await import("../src/weekly-queue.ts");
const { executeMaigretScan, userScansRunning } = await import("../src/scanner.ts");
const { createRescanner } = await import("../src/weekly-rescan.ts");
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
  assert.match(scanner, /const args = \[MAIGRET_SCRIPT, sanitized/);
  assert.match(docker, /COPY scripts \.\/scripts/);
});

test("the weekly job only asks the database for plans it knows", async () => {
  // The plan column is an enum of free, buster and pro. Any other value makes the query, and the job, fail.
  const src = await read("src/weekly-rescan.ts");
  assert.match(src, /\.eq\("current_plan", "pro"\)/);
  assert.doesNotMatch(src, /\.in\("current_plan"/);
});

const NIGHT = new Date("2027-01-04T03:30:00Z");
const later = (minutes: number) => new Date(NIGHT.getTime() + minutes * 60_000);
const queueOf = (...ids: string[]) => ids.map((id) => ({ userId: id, selectors: [sel(id, id, null)] }));

test("the nightly re-scan takes the longest wait first, one username at a time", async () => {
  let queue = queueOf("a", "b");
  const scanned: string[] = [];
  let finish = () => {};
  const check = createRescanner({
    loadQueue: async () => queue,
    userScansRunning: () => 0,
    scan: (s) => new Promise<void>((r) => { scanned.push(s.id); finish = r; }),
  });
  const first = check(NIGHT);
  await new Promise((r) => setImmediate(r));
  assert.equal(await check(later(1)), false);
  finish();
  assert.equal(await first, true);
  queue = queueOf("b");
  const second = check(later(9));
  await new Promise((r) => setImmediate(r));
  finish();
  await second;
  assert.deepEqual(scanned, ["a", "b"]);
});

test("the nightly re-scan waits for user scans and stays within its hours", async () => {
  let users = 1, scans = 0;
  const check = createRescanner({ loadQueue: async () => queueOf("a"), userScansRunning: () => users, scan: async () => void scans++ });
  assert.equal(await check(NIGHT), false);
  users = 0;
  assert.equal(await check(new Date("2027-01-04T02:59:00Z")), false);
  assert.equal(await check(new Date("2027-01-04T08:00:00Z")), false);
  assert.equal(scans, 0);
  assert.equal(await check(NIGHT), true);
});

test("a username that fails waits for the next night, and a database error doesn't stop the job", async () => {
  const scanned: string[] = [];
  let down = false;
  const check = createRescanner({
    loadQueue: async () => { if (down) throw new Error("down"); return queueOf("bad", "ok"); },
    userScansRunning: () => 0,
    scan: async (s) => { scanned.push(s.id); if (s.id === "bad") throw new Error("timed out"); },
  });
  await check(NIGHT);
  await check(later(1));
  assert.equal(await check(later(2)), false);
  down = true;
  assert.equal(await check(later(3)), false);
  down = false;
  await check(later(24 * 60));
  assert.deepEqual(scanned, ["bad", "ok", "bad"]);
});

test("a background scan runs at low priority and doesn't wait for, or count as, a user scan", async () => {
  // Stands in for Maigret: reports its own priority, and "slow" names wait until the file "go" exists
  const dir = await mkdtemp(path.join(tmpdir(), "fake-maigret-"));
  await writeFile(path.join(dir, "python3"), `#!/bin/sh
[ "$2" = "--version" ] && exit 0
name=$2
while [ $# -gt 0 ]; do [ "$1" = "--folderoutput" ] && out=$2; shift; done
case $name in slow*) while [ -d "${dir}" ] && [ ! -f "${dir}/go" ]; do sleep 0.05; done;; esac
echo "{\\"Site\\":{\\"url_user\\":\\"nice-$(ps -o ni= -p $$ | tr -d ' ')\\"}}" > "$out/report_\${name}_simple.json"
`, { mode: 0o755 });
  const oldPath = process.env.PATH;
  let users: ReturnType<typeof executeMaigretScan>[] = [];
  process.env.PATH = `${dir}:${oldPath}`;
  try {
    const usual = Number(execFileSync("ps", ["-o", "ni=", "-p", String(process.pid)]).toString());
    // Both full-scan slots are taken by users
    users = ["slow1", "slow2"].map((n) => executeMaigretScan(n, { allSites: true }));
    assert.equal(userScansRunning(), 2);
    const waited = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("the background scan waited for a user's")), 5000).unref());
    const [background] = await Promise.race([executeMaigretScan("quick", { allSites: true, background: true }), waited]);
    assert.ok(Number(background!.url.slice(5)) >= 19, background!.url);
    assert.equal(userScansRunning(), 2);
    await writeFile(path.join(dir, "go"), "");
    for (const [site] of await Promise.all(users)) assert.equal(site!.url, `nice-${usual}`);
    assert.equal(userScansRunning(), 0);
  } finally {
    await writeFile(path.join(dir, "go"), "");
    await Promise.allSettled(users);
    process.env.PATH = oldPath;
    await rm(dir, { recursive: true, force: true });
  }
});

test("the nightly re-scan never blocks the user, and only our server runs it", async () => {
  const [job, docker, yml] = await Promise.all([read("src/weekly-rescan.ts"), read("Dockerfile"), read(".github/workflows/weekly-scan.yml")]);
  // An unfinished shadow_scans row stops the user from starting a scan
  assert.doesNotMatch(job, /createScanRow|scanId/);
  assert.match(job, /process\.env\.WEEKLY_RESCAN !== "on"\) return/);
  assert.match(docker, /ENV WEEKLY_RESCAN=on/);
  assert.doesNotMatch(yml, /cron/);
});
