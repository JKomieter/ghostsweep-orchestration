// The first scan to match a profile with a breach was refused by the database (42P10: the table has no unique
// rule for the upsert), and the error left the scan on "processing", which also blocked new scans.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.SUPABASE_URL ??= "http://localhost:54321";
process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-key";
const { linkBreaches } = await import("../src/scoring.ts");
const { runUserScan } = await import("../src/pipeline.ts");

const USER = "00000000-0000-4000-8000-000000000001";
type Row = Record<string, unknown>;

/** A small stand-in for the database, with the rules of shadow_profile_breaches: no upsert, and no default id. */
async function withDatabase(links: Row[], run: (scanUpdates: Row[]) => Promise<void>, insertFails = false) {
  const real = globalThis.fetch;
  const scanUpdates: Row[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const table = url.pathname.split("/").pop();
    const method = init?.method ?? "GET";
    if (table === "shadow_profiles") {
      return json([
        { id: "p1", profile_url: "https://www.example.com/sam" },
        { id: "p2", profile_url: "https://other.test/sam" },
      ]);
    }
    if (table === "user_breaches") {
      return json([
        { id: "b1", service_id: "s1", services: { domain: "example.com" } },
        { id: "b2", service_id: "s1", services: { domain: "example.com" } },
      ]);
    }
    if (table === "shadow_profile_breaches") {
      if (method === "GET") return json(links);
      if (insertFails) return json({ code: "XX000", message: "refused" }, 500);
      if (url.searchParams.has("on_conflict")) {
        return json({ code: "42P10", message: "there is no unique or exclusion constraint matching the ON CONFLICT specification" }, 400);
      }
      const rows = JSON.parse(String(init?.body)) as Row[];
      for (const column of ["id", "user_id", "breach_id"]) {
        if (rows.some((r) => !r[column])) return json({ code: "23502", message: `null value in column "${column}"` }, 400);
      }
      links.push(...rows);
      return json(null, 201);
    }
    if (table === "shadow_scans" && method === "PATCH") scanUpdates.push(JSON.parse(String(init?.body)) as Row);
    return json([]);
  }) as typeof fetch;
  try {
    await run(scanUpdates);
  } finally {
    globalThis.fetch = real;
  }
}

test("profiles on breached sites are linked once, however often the scan runs", async () => {
  const links: Row[] = [{ shadow_profile_id: "p1", breach_id: "b1", user_id: USER }];
  await withDatabase(links, async () => {
    assert.equal(await linkBreaches(USER), 1);
    assert.equal(await linkBreaches(USER), 0);
  });
  assert.deepEqual(links.map((l) => [l.shadow_profile_id, l.breach_id]), [["p1", "b1"], ["p1", "b2"]]);
});

test("a scan with a breach match finishes", async () => {
  await withDatabase([], async (updates) => {
    await runUserScan(USER, [], { scanId: "scan" });
    assert.equal(updates.at(-1)?.status, "completed");
  });
});

test("a scan still finishes when only the breach links can't be saved", async () => {
  await withDatabase([], async (updates) => {
    await runUserScan(USER, [], { scanId: "scan" });
    assert.equal(updates.at(-1)?.status, "completed");
  }, true);
});

test("an unexpected error marks the scan as failed instead of leaving it unfinished", async () => {
  await withDatabase([], async (updates) => {
    await assert.rejects(runUserScan("not-a-user-id", [], { scanId: "scan" }));
    assert.equal(updates.at(-1)?.status, "failed");
    assert.equal(updates.at(-1)?.message, "Scan failed: something went wrong on our side. Please run it again.");
  });
});
