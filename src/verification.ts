/**
 * Post-scan profile verification.
 *
 * Maigret says a username is "claimed" on a site; this module confirms it before anyone sees it.
 * A profile is kept only when we can tell a real account from a missing one:
 *
 *   1. Search pages (OP.GG and the like) are never profiles.
 *   2. Sites with an official public lookup (X, TikTok, Medium, Chess.com, GitLab, HackerNews) are asked directly.
 *      Their profile pages look the same for real and made-up usernames.
 *   3. Sites whose page titles name the profile (GitHub, Pinterest…) must name this one.
 *   4. Everything else must show the username, and must NOT show a made-up username the same way.
 *
 * A site we can't read counts as unconfirmed and is dropped. None of this proves the account belongs
 * to the user (someone else can have the same username), so the app calls these possible matches.
 */

import { randomBytes } from "node:crypto";
import type { MaigretSiteResult } from "./scanner.js";

/** Known identity signals for the user being scanned. */
export interface UserIdentity {
  /** All known names: full name, first, last, combined variants */
  names: string[];
  /** The email prefix (local-part) */
  emailPrefix: string;
  /** Full email address (optional) */
  email?: string | undefined;
}

export type ConfidenceLevel = "high" | "medium" | "low";

export interface VerifiedProfile extends MaigretSiteResult {
  confidence: ConfidenceLevel;
  matchedSignals: string[];
}

/** Minimum confidence required to keep a profile. */
const MIN_CONFIDENCE: ConfidenceLevel = "medium";

const CONFIDENCE_RANK: Record<ConfidenceLevel, number> = {
  high: 3,
  medium: 2,
  low: 1,
};

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** Hosts whose Maigret entry is a search page or a sign-up page, never a profile. */
const NOT_PROFILE_HOSTS = ["op.gg"];

/** Official public lookups: given a username, does the account exist? Keyed by site. */
interface Lookup {
  url: (username: string) => string;
  /** Read a 200 answer. Default: a 200 means it exists. */
  exists?: (body: string) => boolean;
  /** Statuses that mean "no such account" (any other failure means we couldn't tell). */
  missing: number[];
}

const LOOKUPS: Record<string, Lookup> = {
  "twitter.com": { url: (u) => `https://publish.twitter.com/oembed?omit_script=1&url=${enc(`https://twitter.com/${u}`)}`, missing: [404] },
  "tiktok.com": { url: (u) => `https://www.tiktok.com/oembed?url=${enc(`https://www.tiktok.com/@${u}`)}`, missing: [400, 404] },
  "medium.com": { url: (u) => `https://medium.com/feed/@${enc(u)}`, missing: [404, 410] },
  "chess.com": { url: (u) => `https://api.chess.com/pub/player/${enc(u.toLowerCase())}`, missing: [404, 410] },
  "gitlab.com": {
    url: (u) => `https://gitlab.com/api/v4/users?username=${enc(u)}`,
    exists: (body) => {
      const users: unknown = JSON.parse(body);
      return Array.isArray(users) && users.length > 0;
    },
    missing: [404],
  },
  // Answers "null" for a name nobody has. Usernames are case-sensitive.
  "news.ycombinator.com": {
    url: (u) => `https://hacker-news.firebaseio.com/v0/user/${enc(u)}.json`,
    exists: (body) => body.trim() !== "null",
    missing: [],
  },
};
LOOKUPS["x.com"] = LOOKUPS["twitter.com"]!;

/**
 * Sites whose real profile pages name the username in <title>, og:title or the page text, but trip the
 * generic checks below (GitHub's code contains "404", Pinterest and YouTube mark real profiles noindex).
 */
const NAMED_PAGE_HOSTS = ["github.com", "gist.github.com", "pinterest.com", "youtube.com", "keybase.io"];

const enc = encodeURIComponent;

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** A search or listing URL (…/search?q=name, …?search=name), not a person's own page. */
export function isSearchUrl(url: string): boolean {
  if (NOT_PROFILE_HOSTS.some((h) => hostOf(url) === h || hostOf(url).endsWith(`.${h}`))) return true;
  try {
    const u = new URL(url);
    if (/\/(search|find|lookup)(\/|$|\.)/i.test(u.pathname)) return true;
    return [...u.searchParams.keys()].some((k) => /^(q|query|search|s|keyword|keywords)$/i.test(k));
  } catch {
    return true; // not a URL we could show anyone
  }
}

/** The same address for a username nobody has, or null when the username isn't in the address. */
export function controlUrl(url: string, username: string): { url: string; username: string } | null {
  const made = `zq${randomBytes(5).toString("hex")}x`;
  for (const form of [username, enc(username)]) {
    const at = url.toLowerCase().lastIndexOf(form.toLowerCase());
    if (at >= "https://".length) return { url: url.slice(0, at) + made + url.slice(at + form.length), username: made };
  }
  return null;
}

/**
 * Fetch the HTML content of a profile URL with a timeout.
 * Returns the raw HTML and the final URL (after redirects), or null on failure.
 */
async function fetchPage(url: string, maxBytes = 100_000): Promise<{ html: string; finalUrl: string } | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);

    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html,application/xhtml+xml",
      },
      redirect: "follow",
    });

    clearTimeout(timeout);

    if (!res.ok) return null;

    // Only read the start (100KB by default) to avoid downloading huge pages
    const reader = res.body?.getReader();
    if (!reader) return null;

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      totalBytes += value.length;
    }

    reader.cancel().catch(() => {});
    return {
      html: new TextDecoder().decode(Buffer.concat(chunks)),
      finalUrl: res.url,
    };
  } catch {
    return null;
  }
}

/**
 * Strip HTML tags and collapse whitespace for text matching.
 */
function stripHtml(html: string): string {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

/**
 * Returns true if the raw HTML has a noindex robots meta tag,
 * indicating the page is deleted, banned, or otherwise suppressed by the site.
 */
function hasNoindexMeta(html: string): boolean {
  // Match both attribute orderings: name first or content first
  return (
    /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex[^"']*["']/i.test(html) ||
    /<meta[^>]+content=["'][^"']*noindex[^"']*["'][^>]+name=["']robots["']/i.test(html)
  );
}

/** <title> plus og:title, lower-cased. */
function pageTitle(html: string): string {
  const title = html.match(/<title[^>]*>([^<]*)/i)?.[1] ?? "";
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']*)/i)?.[1] ?? "";
  return `${title} ${og}`.toLowerCase();
}

/**
 * Returns true if the username appears somewhere in the stripped page text.
 * A genuine profile almost always mentions the username in a heading, breadcrumb,
 * or meta block — even on heavily templated sites.
 */
function usernameInPage(pageText: string, username: string): boolean {
  if (username.length < 3) return true; // too short to be a meaningful signal
  return pageText.includes(username.toLowerCase());
}

/**
 * Common phrases that indicate the profile page exists as a URL but the
 * account/user was not found — i.e. a soft-404 false positive.
 */
const NOT_FOUND_PATTERNS = [
  "user not found",
  "account not found",
  "page not found",
  "profile not found",
  "this account doesn't exist",
  "this account does not exist",
  "no user found",
  "no results found",
  "doesn't exist",
  "does not exist",
  "sorry, nothing to see here",
  "sorry, this page isn't available",
  "the link you followed may be broken",
  "content unavailable",
  "this page is unavailable",
  "could not be found",
  "couldn't find that page",
  "has not filled out their profile",
  "hasn't filled out their profile",
  "profile is empty",
  "no profile information",
  "nothing here yet",
  "this user hasn't posted anything",
  "this user has not posted anything",
  "member has not added any information",
  "no posts yet",
  "hasn't shared anything yet",
  "has not shared anything yet",
  // Wiki / Fandom user namespace pages
  "has not filled out their profile page yet",
  "this user has not filled out their profile",
  "user has not filled out",
  "no user page has been created",
  "there is currently no text in this page",
  "this user prefers to keep an air of mystery",
];

/** Minimum stripped-text length to be considered a real profile page (chars). */
const MIN_PAGE_LENGTH = 200;

/**
 * Returns true when the page is almost certainly a false positive:
 * either the visible text is too thin to be a real profile, or it
 * contains a canonical "not found" phrase — checked against both
 * stripped text AND raw HTML so patterns embedded inside <script>
 * JSON blobs or template strings on JS-rendered sites are still caught.
 */
function isEmptyOrNotFound(pageText: string, rawHtml?: string): boolean {
  if (pageText.trim().length < MIN_PAGE_LENGTH) return true;
  if (rawHtml && /\b404\b|not found/i.test(pageTitle(rawHtml))) return true;
  if (/\b(error 404|404 (error|not found|page))\b/.test(pageText)) return true;
  const lowerRaw = rawHtml ? rawHtml.toLowerCase() : "";
  return NOT_FOUND_PATTERNS.some((p) => pageText.includes(p) || lowerRaw.includes(p));
}

/**
 * Returns true if the URL looks like a wiki User: namespace page
 * (MediaWiki, Fandom, etc.). These are almost always false positives
 * when the username has no real content on the wiki.
 */
function isWikiUserPageUrl(url: string): boolean {
  return /\/wiki\/user[_:]|\/w\/user[_:]|\/index\.php\?title=user[_:]/i.test(url);
}

/**
 * Check how many identity signals appear in the page text.
 */
function matchSignals(
  pageText: string,
  identity: UserIdentity,
  username: string
): { matched: string[]; confidence: ConfidenceLevel } {
  const matched: string[] = [];

  // Check each known name
  for (const name of identity.names) {
    if (name.length >= 3 && pageText.includes(name.toLowerCase())) {
      matched.push(`name:"${name}"`);
    }
  }

  // Check the scanned username (only if it's reasonably unique — 4+ chars)
  if (username.length >= 4 && pageText.includes(username.toLowerCase())) {
    matched.push(`username:"${username}"`);
  }

  // Check full email
  if (identity.email && pageText.includes(identity.email.toLowerCase())) {
    matched.push(`email:"${identity.email}"`);
  }

  let confidence: ConfidenceLevel;
  if (matched.length >= 2) {
    confidence = "high";
  } else if (matched.length === 1) {
    confidence = "medium";
  } else {
    confidence = "low";
  }

  return { matched, confidence };
}

/** Ask a site's official lookup. "unknown" when it's rate limited, down or answers oddly. */
async function lookUp(lookup: Lookup, username: string): Promise<"exists" | "missing" | "unknown"> {
  try {
    const res = await fetch(lookup.url(username), {
      signal: AbortSignal.timeout(8_000),
      headers: { "User-Agent": "GhostSweep/1.0" },
    });
    if (lookup.missing.includes(res.status)) return "missing";
    if (!res.ok) return "unknown";
    if (!lookup.exists) return "exists";
    return lookup.exists(await res.text()) ? "exists" : "missing";
  } catch {
    return "unknown";
  }
}

type PageVerdict = { ok: true; pageText: string } | { ok: false; reason: string };

/** Does this address show a real profile page for this username? */
async function checkPage(url: string, username: string): Promise<PageVerdict> {
  const namedPage = NAMED_PAGE_HOSTS.includes(hostOf(url));
  // Pinterest only names the profile over a megabyte into the page
  const fetched = await fetchPage(url, namedPage ? 2_000_000 : undefined);
  if (!fetched) return { ok: false, reason: "fetch-failed" };

  const { html, finalUrl } = fetched;
  const name = username.toLowerCase();
  const pageText = stripHtml(html);

  if (namedPage) {
    const named = usernameInPage(`${pageTitle(html)} ${pageText}`, name);
    return named ? { ok: true, pageText } : { ok: false, reason: "username-not-in-page" };
  }

  // LinkedIn puts the person's name, not the username, in the title, and refuses pages that don't exist
  if (hostOf(url).endsWith("linkedin.com")) {
    const real = finalUrl.toLowerCase().includes(`/in/${name}`) && /\| linkedin/.test(pageTitle(html));
    return real ? { ok: true, pageText } : { ok: false, reason: "not-a-profile" };
  }

  // Deleted, banned or suppressed by the site
  if (hasNoindexMeta(html)) return { ok: false, reason: "noindex-meta" };

  // Silently sent to a homepage or search page
  if (!finalUrl.toLowerCase().includes(name) || isSearchUrl(finalUrl)) return { ok: false, reason: "redirected-away" };

  // Raw HTML too, so phrases inside <script> JSON (JS-rendered wiki/fandom pages) are caught
  if (isEmptyOrNotFound(pageText, html)) return { ok: false, reason: "empty-or-not-found" };

  if (!usernameInPage(pageText, name)) return { ok: false, reason: "username-not-in-page" };

  return { ok: true, pageText };
}

/** Confirm one claimed profile (see the rules at the top of this file). */
async function verifyProfile(profile: MaigretSiteResult, identity: UserIdentity, username: string): Promise<VerifiedProfile> {
  const drop = (reason: string): VerifiedProfile => ({ ...profile, confidence: "low", matchedSignals: [reason] });

  if (isSearchUrl(profile.url)) return drop("not-a-profile-page");

  const lookup = LOOKUPS[hostOf(profile.url)];
  if (lookup) {
    const answer = await lookUp(lookup, username);
    if (answer !== "exists") return drop(`lookup-${answer}`);
    return { ...profile, confidence: "medium", matchedSignals: ["official-lookup"] };
  }

  const page = await checkPage(profile.url, username);
  if (!page.ok) return drop(page.reason);

  const { matched, confidence } = matchSignals(page.pageText, identity, username);

  // A MediaWiki / Fandom "User:" page exists for every username, with only wiki boilerplate on it
  if (isWikiUserPageUrl(profile.url) && matched.length < 2 && /cc-by-sa|creative commons/.test(page.pageText)) {
    return drop("wiki-empty-user-page");
  }

  // Last check: if the site shows a made-up username the same way, its page proves nothing
  const control = controlUrl(profile.url, username);
  if (!control) return drop("username-not-in-url");
  if ((await checkPage(control.url, control.username)).ok) return drop("matches-any-username");

  return {
    ...profile,
    confidence: CONFIDENCE_RANK[confidence] < CONFIDENCE_RANK.medium ? "medium" : confidence,
    matchedSignals: matched.length > 0 ? matched : ["profile-page"],
  };
}

/**
 * Verify a batch of claimed Maigret results.
 *
 * `username` is the username that was scanned, which isn't always the user's email prefix.
 * Returns only profiles that meet the minimum confidence threshold.
 */
export async function verifyProfiles(
  results: MaigretSiteResult[],
  identity: UserIdentity,
  username: string
): Promise<VerifiedProfile[]> {
  const claimed = results.filter((r) => r.status === "claimed");

  if (claimed.length === 0) return [];

  console.log(`[verify] Verifying ${claimed.length} claimed profiles...`);

  // Process in batches of 5 to avoid overwhelming targets
  const BATCH_SIZE = 5;
  const verified: VerifiedProfile[] = [];

  for (let i = 0; i < claimed.length; i += BATCH_SIZE) {
    const batch = claimed.slice(i, i + BATCH_SIZE);
    verified.push(...(await Promise.all(batch.map((p) => verifyProfile(p, identity, username)))));
  }

  // Filter by minimum confidence
  const minRank = CONFIDENCE_RANK[MIN_CONFIDENCE];
  const kept = verified.filter((v) => CONFIDENCE_RANK[v.confidence] >= minRank);
  const dropped = verified.filter((v) => CONFIDENCE_RANK[v.confidence] < minRank);

  console.log(
    `[verify] Results: ${kept.length} kept, ${dropped.length} dropped` +
    (dropped.length ? ` (${dropped.map((d) => `${d.siteName}: ${d.matchedSignals[0]}`).join(", ")})` : "")
  );

  return kept;
}

/**
 * Build a UserIdentity from Supabase auth user metadata.
 */
export function buildIdentity(
  emailPrefix: string,
  email?: string,
  metadata?: Record<string, unknown>
): UserIdentity {
  const names: string[] = [];

  if (metadata) {
    const fullName = metadata.full_name as string | undefined;
    const name = metadata.name as string | undefined;
    const firstName = metadata.first_name as string | undefined;
    const lastName = metadata.last_name as string | undefined;

    if (fullName) {
      names.push(fullName.trim().toLowerCase());
      // Also add without spaces for matching "joelkomieter" style
      names.push(fullName.trim().toLowerCase().replace(/\s+/g, ""));
    }
    if (name && name !== fullName) {
      names.push(name.trim().toLowerCase());
      names.push(name.trim().toLowerCase().replace(/\s+/g, ""));
    }
    if (firstName) names.push(firstName.trim().toLowerCase());
    if (lastName) names.push(lastName.trim().toLowerCase());
    if (firstName && lastName) {
      const first = firstName.trim().toLowerCase();
      const last = lastName.trim().toLowerCase();
      names.push(`${first} ${last}`);
      names.push(`${first}${last}`);
    }
  }

  // Deduplicate
  const uniqueNames = [...new Set(names.filter(Boolean))];

  return {
    names: uniqueNames,
    emailPrefix,
    email,
  };
}
