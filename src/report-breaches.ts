/**
 * The breaches in the PDF report and scan email: the same set the dashboard counts (lib/breaches.ts in the web app).
 *
 * user_breaches only holds breaches tied to an account we found. email_breaches holds every breach
 * for the user's connected addresses and their confirmed sign-up address.
 */
import type { User } from "@supabase/supabase-js";
import supabase from "./supabase.js";

/** Whether the check ran, so a missing or failed one never reads as "no breaches" */
export type BreachCheckState = "ok" | "failed" | "not_checked";

export interface BreachRecord {
  event_name: string;
  date: string | null;
  description: string | null;
  /** The user's accounts it affects; empty when we didn't find one */
  services: string[];
  emails: string[];
}

export interface BreachRow {
  id: string;
  name: string | null;
  domain: string | null;
  breach_date: string | null;
  description: string | null;
}
export interface AccountBreachRow {
  service_id: string;
  email: string | null;
  breaches: BreachRow | null;
  services: { name: string | null } | null;
}
export interface EmailBreachRow {
  email: string;
  breaches: BreachRow | null;
}
export interface AddressCheck {
  email: string;
  checkedAt: string | null;
  failedAt: string | null;
}

/** HIBP descriptions contain links; the PDF needs plain text. */
export function plainText(html: string | null): string | null {
  const text = (html ?? "")
    .replace(/<[^>]*>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

const normalizeDomain = (domain: string | null): string =>
  (domain ?? "").trim().toLowerCase().replace(/^www\./, "").replace(/\.+$/, "");

/** One record per breach, newest first. */
export function mergeBreaches(input: {
  accountBreaches: AccountBreachRow[];
  /** Services of the user's accounts that aren't deleted */
  ownedServiceIds: Set<string>;
  emailBreaches: EmailBreachRow[];
  /** Connected addresses and the confirmed sign-up address, lower case */
  addresses: Set<string>;
  /** Domains the user said aren't theirs (user_excluded_domains) */
  hiddenDomains: string[];
}): BreachRecord[] {
  const byBreach = new Map<string, BreachRecord>();
  const add = (breach: BreachRow, email: string | null, service: string | null): void => {
    const key = breach.name ? `name:${breach.name}` : `id:${breach.id}`;
    let record = byBreach.get(key);
    if (!record) {
      record = {
        event_name: breach.name ?? "Unknown Breach",
        date: breach.breach_date,
        description: plainText(breach.description),
        services: [],
        emails: [],
      };
      byBreach.set(key, record);
    }
    const address = email?.toLowerCase();
    if (address && !record.emails.includes(address)) record.emails.push(address);
    if (service && !record.services.includes(service)) record.services.push(service);
  };
  const isHidden = (domain: string | null): boolean => {
    const d = normalizeDomain(domain);
    return !!d && input.hiddenDomains.map(normalizeDomain).some((x) => !!x && (d === x || d.endsWith(`.${x}`)));
  };

  for (const row of input.accountBreaches)
    if (row.breaches && input.ownedServiceIds.has(row.service_id)) add(row.breaches, row.email, row.services?.name ?? null);
  for (const row of input.emailBreaches)
    if (row.breaches && input.addresses.has(row.email.toLowerCase()) && !isHidden(row.breaches.domain))
      add(row.breaches, row.email, null);

  return [...byBreach.values()].sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
}

/** failed: some address's latest check failed. ok: there is an address, and every one was checked. */
export function checkState(checks: AddressCheck[]): BreachCheckState {
  const time = (v: string | null): number => (v ? new Date(v).getTime() : 0);
  if (checks.some((c) => c.failedAt && time(c.failedAt) >= time(c.checkedAt))) return "failed";
  return checks.length > 0 && checks.every((c) => c.checkedAt) ? "ok" : "not_checked";
}

/** The web app's check of the confirmed sign-up address (lib/signup-breach-check.ts there) */
function signupCheck(user: User | null | undefined, email: string | null): AddressCheck | null {
  const r = user?.app_metadata?.signup_breach_check as
    | { email: string; status: string; at: string; okAt?: string | null }
    | undefined;
  if (!r || r.email !== email || r.status === "cleared") return null;
  return r.status === "ok"
    ? { email: r.email, checkedAt: r.at, failedAt: null }
    : { email: r.email, checkedAt: r.okAt ?? null, failedAt: r.at };
}

const PAGE = 1000;

type Page = PromiseLike<{ data: unknown; error: { message: string } | null }>;

/** Every row of a query, a page at a time. Throws on error. */
export async function fetchAll<T>(what: string, page: (from: number, to: number) => Page): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await page(from, from + PAGE - 1);
    if (error) throw new Error(`Could not load ${what}: ${error.message}`);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

const BREACH = "breaches ( id, name, domain, breach_date, description )";

/** Throws on any database error, so a failed lookup never reads as "no breaches". */
export async function fetchReportBreaches(
  userId: string,
  user: User | null | undefined
): Promise<{ breaches: BreachRecord[]; breachCheck: BreachCheckState }> {
  const table = <T>(name: string, columns: string, order = "id"): Promise<T[]> =>
    fetchAll<T>(name, (from, to) =>
      supabase.from(name).select(columns).eq("user_id", userId).order(order).range(from, to)
    );

  type Inbox = { last_breach_check_at: string | null; breach_check_failed_at: string | null };
  const [accountBreaches, accounts, emailBreaches, hidden, gmail, outlook] = await Promise.all([
    table<AccountBreachRow>("user_breaches", `service_id, email, ${BREACH}, services ( name )`),
    table<{ service_id: string; status: string | null }>("user_services", "service_id, status"),
    table<EmailBreachRow>("email_breaches", `email, ${BREACH}`),
    table<{ domain: string }>("user_excluded_domains", "domain", "domain"),
    table<Inbox & { gmail_address: string }>(
      "gmail_accounts", "gmail_address, last_breach_check_at, breach_check_failed_at", "gmail_address"),
    table<Inbox & { outlook_address: string }>(
      "microsoft_accounts", "outlook_address, last_breach_check_at, breach_check_failed_at", "outlook_address"),
  ]);

  const toCheck = (email: string, r: Inbox): AddressCheck => ({
    email: email.toLowerCase(),
    checkedAt: r.last_breach_check_at,
    failedAt: r.breach_check_failed_at,
  });
  const checks = [
    ...gmail.map((r) => toCheck(r.gmail_address, r)),
    ...outlook.map((r) => toCheck(r.outlook_address, r)),
  ];
  const addresses = new Set(checks.map((c) => c.email));

  // Only once confirmed: anyone can type someone else's address into the sign-up form
  const signupEmail = user?.email && user.email_confirmed_at ? user.email.toLowerCase() : null;
  const signup = signupCheck(user, signupEmail);
  if (signup && !addresses.has(signup.email)) checks.push(signup);
  if (signupEmail) addresses.add(signupEmail);

  return {
    breaches: mergeBreaches({
      accountBreaches,
      ownedServiceIds: new Set(accounts.filter((a) => a.status !== "deleted").map((a) => a.service_id)),
      emailBreaches,
      addresses,
      hiddenDomains: hidden.map((h) => h.domain),
    }),
    breachCheck: checkState(checks),
  };
}

/** The count for the scan email. The email still goes out if the lookup fails, and says so. */
export async function countReportBreaches(
  userId: string,
  user: User | null | undefined
): Promise<{ breachCount: number; breachCheck: BreachCheckState }> {
  try {
    const { breaches, breachCheck } = await fetchReportBreaches(userId, user);
    return { breachCount: breaches.length, breachCheck };
  } catch (err) {
    console.error("[report] Could not count breaches for the scan email:", err);
    return { breachCount: 0, breachCheck: "failed" };
  }
}
