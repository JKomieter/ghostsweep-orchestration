import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createSlots } from "../src/scan-slots.ts";
import { isSensitiveProfile } from "../src/sensitive-sites.ts";

test("no more than the limit run at once, in order, and a failure frees its slot", async () => {
  const slot = createSlots(2);
  let running = 0, most = 0;
  const order: number[] = [];
  const job = (n: number) =>
    slot(async () => {
      most = Math.max(most, ++running);
      order.push(n);
      await new Promise((r) => setTimeout(r, 5));
      running--;
      if (n === 1) throw new Error("boom");
    }).catch(() => undefined);
  await Promise.all([0, 1, 2, 3, 4, 5].map(job));
  assert.equal(most, 2);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5]);
});

// Maigret searched other names it saw on a profile, timing out and mixing in strangers' accounts
test("Maigret always runs without recursion", async () => {
  const src = await readFile(new URL("../src/scanner.ts", import.meta.url), "utf8");
  assert.match(src, /BASE_ARGS = \[[^\]]*"--no-recursion"/);
  assert.equal(src.match(/\.\.\.BASE_ARGS/g)?.length, 2);
});

test("adult and dating sites are recognised by address or tag", () => {
  assert.equal(isSensitiveProfile("https://www.xvideos.com/profiles/marla"), true);
  assert.equal(isSensitiveProfile("https://marla.tumblr.com/"), false);
  assert.equal(isSensitiveProfile("https://de.pornhub.com/users/marla"), true);
  assert.equal(isSensitiveProfile("https://unknown.example/marla", ["porn"]), true);
  assert.equal(isSensitiveProfile("https://github.com/marla"), false);
});

test("a shadow match is never saved as one of the user's accounts", async () => {
  for (const f of ["pipeline.ts", "ingestion.ts", "scan-all.ts", "teaser.ts"]) {
    const src = await readFile(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /from\("user_services"\)/, f);
  }
});
