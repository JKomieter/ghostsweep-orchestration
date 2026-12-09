// Every email must go through src/email-gate.ts. This fails if any other file talks to the provider.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const ALLOWED = new Set(["src/email-gate.ts"]);
const PROVIDER = [/from\s+["']resend["']/, /import\(\s*["']resend["']\s*\)/, /require\(\s*["']resend["']\s*\)/, /api\.resend\.com/, /\bnew Resend\(/];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|js|mjs|cjs)$/.test(name) ? [path] : [];
  });
}

test("only the email gate talks to the email provider", () => {
  const offenders = files(join(ROOT, "src"))
    .map((path) => relative(ROOT, path))
    .filter((rel) => !ALLOWED.has(rel))
    .filter((rel) => PROVIDER.some((re) => re.test(readFileSync(join(ROOT, rel), "utf8"))));
  assert.deepEqual(offenders, [], `send email through src/email-gate.ts instead: ${offenders.join(", ")}`);
});
