import { test } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";
import { inflateSync } from "node:zlib";

process.env.SUPABASE_URL = "http://supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
const { checkState, fetchReportBreaches, mergeBreaches, plainText } = await import("../src/report-breaches.ts");
const { buildReportPdf } = await import("../src/report.ts");

const breach = (name: string, breach_date = "2020-01-01", domain = `${name.toLowerCase()}.com`) => ({
  id: name, name, domain, breach_date, description: null,
});
const base = {
  accountBreaches: [], ownedServiceIds: new Set<string>(), emailBreaches: [],
  addresses: new Set(["sam@example.com"]), hiddenDomains: [],
};

test("breaches with no account found are listed, each breach once, newest first", () => {
  const out = mergeBreaches({
    ...base,
    accountBreaches: [
      { service_id: "s1", email: "sam@example.com", breaches: breach("Adobe", "2013-10-04"), services: { name: "Adobe" } },
      { service_id: "s2", email: "sam@example.com", breaches: breach("Adobe", "2013-10-04"), services: { name: "Behance" } },
      { service_id: "deleted", email: "sam@example.com", breaches: breach("Gone"), services: { name: "Gone" } },
    ],
    ownedServiceIds: new Set(["s1", "s2"]),
    emailBreaches: [
      { email: "Sam@example.com", breaches: breach("Adobe", "2013-10-04") },
      { email: "sam@example.com", breaches: breach("Canva", "2019-05-24") },
      { email: "old@example.com", breaches: breach("Disconnected") },
      { email: "sam@example.com", breaches: breach("Hidden", "2021-01-01", "www.shop.family.com") },
    ],
    hiddenDomains: ["family.com"],
  });
  assert.deepEqual(out.map((b) => [b.event_name, b.services, b.emails]), [
    ["Canva", [], ["sam@example.com"]],
    ["Adobe", ["Adobe", "Behance"], ["sam@example.com"]],
  ]);
});

test("a failed or missing check is never 'no breaches'", () => {
  const at = "2026-12-25T00:00:00Z", before = "2026-12-20T00:00:00Z";
  assert.equal(checkState([]), "not_checked");
  assert.equal(checkState([{ email: "a", checkedAt: at, failedAt: before }]), "ok");
  assert.equal(checkState([{ email: "a", checkedAt: before, failedAt: at }]), "failed");
  assert.equal(checkState([{ email: "a", checkedAt: at, failedAt: null }, { email: "b", checkedAt: null, failedAt: null }]), "not_checked");
});

test("a database error stops the report instead of showing none", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response('{"message":"down"}', { status: 400 }));
  await assert.rejects(fetchReportBreaches("u", null), /Could not load/);
});

test("descriptions lose their HTML", () => {
  assert.equal(plainText('In 2020, <a href="https://x.test">Acme</a> lost &quot;data&quot; &amp; more.'), 'In 2020, Acme lost "data" & more.');
  assert.equal(plainText(null), null);
});

/** Text of each page's content stream, in page order (pdfkit writes text as hex) */
function pageTexts(pdf: Buffer): string[] {
  const raw = pdf.toString("latin1");
  const object = (id: string) => raw.slice(raw.indexOf(`\n${id} 0 obj`));
  const kids = /\/Kids \[(.*?)\]/s.exec(raw)![1]!;
  return [...kids.matchAll(/(\d+) 0 R/g)].map(([, page]) => {
    const content = object(/\/Contents (\d+) 0 R/.exec(object(page!))![1]!);
    const start = content.indexOf("stream\n") + 7;
    const length = Number(/\/Length (\d+)/.exec(content)![1]);
    const ops = inflateSync(Buffer.from(content.slice(start, start + length), "latin1")).toString("latin1");
    return [...ops.matchAll(/\[(.*?)\] TJ/g)]
      .map((m) => [...m[1]!.matchAll(/<([0-9a-f]+)>/g)].map((h) => Buffer.from(h[1]!, "hex").toString("latin1")).join(""))
      .join("\n");
  });
}

test("pages are numbered in order with the real total, and unchecked isn't shown as clear", async (t) => {
  t.mock.method(https, "get", () => {
    const req = new EventEmitter();
    process.nextTick(() => req.emit("error", new Error("offline")));
    return req;
  });
  const data = {
    userId: "u", userEmail: "sam@example.com", firstName: "Sam", generatedAt: "2026-12-25T00:00:00Z", securityScore: 80,
    recoverableAssets: [], connectedEmails: [], breachCheck: "ok" as const,
    inboxAccounts: Array.from({ length: 80 }, (_, i) => ({ service_name: `S${i}`, category: "Other", last_seen_at: null, email: null, source: "gmail" })),
    shadowProfiles: Array.from({ length: 50 }, (_, i) => ({ site_name: `P${i}`, profile_url: `https://p${i}.example/sam`, last_verified_at: null, deletion_url: "https://help.example/delete" })),
    breaches: Array.from({ length: 20 }, (_, i) => ({ event_name: `B${i}`, date: "2020-01-01", description: null, services: [], emails: ["sam@example.com"] })),
  };
  const pages = pageTexts(await buildReportPdf(data));
  assert.ok(pages.length > 10);
  assert.doesNotMatch(pages[0]!, / \/ \d+$/m);
  pages.slice(1).forEach((text, i) => assert.match(text, new RegExp(`^${i + 2} / ${pages.length}$`, "m")));

  const unchecked = pageTexts(await buildReportPdf({ ...data, breaches: [], breachCheck: "not_checked" })).join("\n");
  assert.match(unchecked, /Not checked yet\./);
  assert.doesNotMatch(unchecked, /No breaches/);
});
