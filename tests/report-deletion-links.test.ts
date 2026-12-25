import { test, mock } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import { EventEmitter } from "node:events";

process.env.SUPABASE_URL = "http://supabase.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
const { candidateDomains, findDeletionUrl } = await import("../src/deletion-links.ts");
const { buildReportPdf, fetchReportData } = await import("../src/report.ts");
type Service = import("../src/deletion-links.ts").ServiceRow;

const service = (domain: string, playbook: object | null, parent: string | null = null): Service => ({
  id: domain,
  domain,
  parent_service_id: parent,
  service_deletion_playbooks: playbook && {
    deletion_url: `https://help.${domain}/delete`,
    verified_at: "2026-12-01T00:00:00Z",
    link_status: "ok",
    ...playbook,
  },
});

test("only checked pages that still work are used, never a guess", () => {
  const url = (playbook: object | null) => findDeletionUrl("https://www.example.com/sam", [service("example.com", playbook)]);
  assert.equal(url({}), "https://help.example.com/delete");
  assert.equal(url({ link_status: "blocked" }), "https://help.example.com/delete");
  assert.equal(url({ verified_at: null }), null);
  assert.equal(url({ deletion_url: null }), null);
  assert.equal(url({ deletion_url: "javascript:alert(1)" }), null);
  for (const link_status of ["not_found", "dns_failed", "redirects_home", "redirects_elsewhere", "removed"])
    assert.equal(url({ link_status }), null, link_status);
  assert.equal(url(null), null);
  assert.equal(findDeletionUrl("https://unknown.example/sam", []), null);
  assert.equal(findDeletionUrl("not a url", [service("example.com", {})]), null);
});

test("subdomains use the site's page; lookalike domains don't", () => {
  assert.deepEqual(candidateDomains("https://gist.github.com/sam"), ["gist.github.com", "github.com"]);
  const github = service("github.com", {});
  assert.equal(findDeletionUrl("https://gist.github.com/sam", [service("gist.github.com", null, "github.com"), github]), "https://help.github.com/delete");
  assert.equal(findDeletionUrl("https://notgithub.com/sam", [github]), null);
  // A subdomain that is its own service doesn't borrow an unrelated page
  assert.equal(findDeletionUrl("https://shop.github.com/sam", [service("shop.github.com", null), github]), null);
});

test("signed-in matches reach the report with their checked page", async (t) => {
  const asked: URL[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input);
    asked.push(url);
    const table = url.pathname.split("/").pop();
    const rows =
      table === "shadow_profiles"
        ? [
            { site_name: "Example", profile_url: "https://example.com/sam", last_verified_at: null },
            { site_name: "Tinder", profile_url: "https://tinder.com/@sam", last_verified_at: null },
          ]
        : table === "services" ? [service("example.com", {})] : [];
    return new Response(JSON.stringify(rows), { status: 200, headers: { "content-type": "application/json" } });
  });
  const { shadowProfiles } = await fetchReportData("00000000-0000-4000-8000-000000000000");
  assert.deepEqual(shadowProfiles, [
    { site_name: "Example", profile_url: "https://example.com/sam", last_verified_at: null, deletion_url: "https://help.example.com/delete" },
  ]);
  // Signed-in rows have is_teaser = null, which "eq.false" never matches
  const profiles = asked.find((u) => u.pathname.endsWith("/shadow_profiles"))!;
  assert.equal(profiles.searchParams.get("is_teaser"), "not.is.true");
});

test("the PDF links to the checked page and has no made-up link", async () => {
  // No network for the logo
  mock.method(https, "get", () => {
    const req = new EventEmitter();
    process.nextTick(() => req.emit("error", new Error("offline")));
    return req;
  });
  const pdf = await buildReportPdf({
    userId: "u", userEmail: "sam@example.com", firstName: "Sam", generatedAt: "2026-12-25T00:00:00Z", securityScore: 80,
    inboxAccounts: [], breaches: [], breachCheck: "ok", recoverableAssets: [], connectedEmails: [],
    shadowProfiles: [
      { site_name: "Example", profile_url: "https://example.com/sam", last_verified_at: null, deletion_url: "https://help.example.com/a-long-address/how-to-delete-your-account" },
      { site_name: "Other", profile_url: "https://other.example/sam", last_verified_at: null, deletion_url: null },
    ],
  });
  mock.restoreAll();
  const links = [...pdf.toString("latin1").matchAll(/\/URI \((.*?)\)/g)].map((m) => m[1]);
  assert.deepEqual(links, ["https://example.com/sam", "https://help.example.com/a-long-address/how-to-delete-your-account"]);
});
