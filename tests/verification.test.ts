// Which "claimed" profiles we keep. fetch is faked with what each site really answers for a real and
// a made-up username (measured from the server on 2026-12-25). No network.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { verifyProfiles, buildIdentity, isSearchUrl, controlUrl } from "../src/verification.ts";

const realFetch = globalThis.fetch;
type Answer = { status?: number; body?: string };
let answer: (url: string) => Answer;
let asked: string[];

beforeEach(() => {
  asked = [];
  globalThis.fetch = (async (input: string | URL) => {
    const url = String(input);
    asked.push(url);
    const { status = 200, body = "" } = answer(url);
    const res = new Response(body, { status });
    Object.defineProperty(res, "url", { value: url });
    return res;
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const claimed = (siteName: string, url: string) => ({ siteName, url, status: "claimed", tags: [] });
const keep = async (siteName: string, url: string, username = "marla.quist") =>
  (await verifyProfiles([claimed(siteName, url)], buildIdentity("someone-else"), username)).length === 1;
const filler = "Joined in 2019. Posts, followers and photos. ".repeat(10);
const page = (title: string, text: string) => ({ body: `<html><head><title>${title}</title></head><body>${text} ${filler}</body></html>` });

test("a search page is never a profile, whatever it shows", async () => {
  answer = () => page("marla.quist", "marla.quist");
  assert.equal(await keep("OP.GG [LoL] Oceania", "https://op.gg/lol/summoners/search?q=marla.quist&region=oce"), false);
  assert.equal(await keep("StackOverflow", "https://stackoverflow.com/users/filter?search=marla.quist"), false);
  assert.deepEqual(asked, [], "not even fetched");
  assert.equal(isSearchUrl("https://news.ycombinator.com/user?id=pg"), false);
});

test("sites with the same page for everyone are confirmed by their official lookup", async () => {
  const sites = [
    ["Twitter", "https://twitter.com/marla.quist", 404],
    ["TikTok", "https://www.tiktok.com/@marla.quist", 400],
    ["Medium", "https://medium.com/@marla.quist", 404],
    ["Chess", "https://www.chess.com/member/marla.quist", 404],
  ] as const;
  for (const [name, url, missing] of sites) {
    answer = () => ({ body: "{}" });
    assert.equal(await keep(name, url), true, `${name} exists`);
    answer = () => ({ status: missing });
    assert.equal(await keep(name, url), false, `${name} missing`);
    answer = () => ({ status: 429 });
    assert.equal(await keep(name, url), false, `${name} couldn't be asked`);
  }
  answer = () => ({ body: "[]" });
  assert.equal(await keep("GitLab", "https://gitlab.com/marla.quist"), false);
  answer = () => ({ body: '[{"id":1}]' });
  assert.equal(await keep("GitLab", "https://gitlab.com/marla.quist"), true);
});

test("a big-name site we can't read is dropped, not trusted", async () => {
  answer = () => ({ status: 400, body: "Error" });
  assert.equal(await keep("Facebook", "https://www.facebook.com/marla.quist/"), false);
});

test("a real GitHub or Pinterest page is kept even though its code mentions 404 or noindex", async () => {
  answer = (url) =>
    url.includes("marla.quist")
      ? { body: `<title>marla.quist · GitHub</title><meta name="robots" content="noindex"><script>{"404":"x"}</script>marla.quist` }
      : { status: 404 };
  assert.equal(await keep("GitHub", "https://github.com/marla.quist"), true);
  assert.equal(await keep("Pinterest", "https://www.pinterest.com/marla.quist/"), true);
});

test("a page that repeats any username back proves nothing", async () => {
  answer = (url) => page("Players", `Results for ${url.split("/").pop()}`);
  assert.equal(await keep("Echo", "https://echo.example/player/marla.quist"), false);
});

test("a site that only has a page for real users is kept, checked against the scanned username", async () => {
  answer = (url) => (url.includes("marla.quist") ? page("marla.quist", "About marla.quist") : { status: 404 });
  assert.equal(await keep("Forum", "https://forum.example/u/marla.quist"), true);
});

test("empty and not-found pages are dropped", async () => {
  answer = () => page("404 Not Found", "marla.quist");
  assert.equal(await keep("A", "https://a.example/marla.quist"), false);
  answer = () => ({ body: "<title>marla.quist</title>marla.quist" });
  assert.equal(await keep("B", "https://b.example/marla.quist"), false);
});

test("the made-up username replaces only the username, never the domain", () => {
  assert.match(controlUrl("https://forum.example/u/marla", "marla")!.url, /^https:\/\/forum\.example\/u\/zq[0-9a-f]{10}x$/);
  assert.match(controlUrl("https://marla.blog.example/", "marla")!.url, /^https:\/\/zq[0-9a-f]{10}x\.blog\.example\/$/);
  assert.equal(controlUrl("https://forum.example/u/77", "marla"), null);
});
