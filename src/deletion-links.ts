/**
 * Deletion pages for the sites in the PDF report.
 *
 * Only pages a person has checked (service_deletion_playbooks.verified_at) are used. The weekly link
 * check in ghostsweep-api and user reports can both withdraw one. A site without a checked page gets
 * no link: a guessed address sends people to a dead page.
 */
import supabase from "./supabase.js";

export interface PlaybookLink {
  deletion_url: string | null;
  verified_at: string | null;
  link_status: string | null;
}

export interface ServiceRow {
  id: string;
  domain: string | null;
  parent_service_id: string | null;
  service_deletion_playbooks: PlaybookLink | PlaybookLink[] | null;
}

/** The link check found these gone. "blocked" and "unreachable" only mean the site refused our server. */
const DEAD_LINK = new Set(["not_found", "dns_failed", "redirects_home", "redirects_elsewhere", "removed"]);

const SERVICE_COLUMNS =
  "id, domain, parent_service_id, service_deletion_playbooks(deletion_url, verified_at, link_status)";

/** The profile's host, then each parent domain: "gist.github.com" -> ["gist.github.com", "github.com"]. */
export function candidateDomains(profileUrl: string): string[] {
  let host: string;
  try {
    host = new URL(profileUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  const labels = host.split(".");
  return labels.slice(0, -1).map((_, i) => labels.slice(i).join("."));
}

function checkedUrl(service: ServiceRow | undefined): string | null {
  const joined = service?.service_deletion_playbooks;
  const playbook = Array.isArray(joined) ? joined[0] : joined;
  if (!playbook?.verified_at || !playbook.deletion_url) return null;
  if (DEAD_LINK.has(playbook.link_status ?? "")) return null;
  return /^https?:\/\//i.test(playbook.deletion_url) ? playbook.deletion_url : null;
}

/**
 * The checked deletion page for a profile, or null. The closest matching service decides, using its
 * parent service's page if it has none of its own.
 */
export function findDeletionUrl(profileUrl: string, services: ServiceRow[]): string | null {
  for (const domain of candidateDomains(profileUrl)) {
    const service = services.find((s) => s.domain?.toLowerCase() === domain);
    if (!service) continue;
    return checkedUrl(service) ?? checkedUrl(services.find((s) => s.id === service.parent_service_id));
  }
  return null;
}

/** Services (and their parents) behind these profiles. Throws, so a failed lookup never reads as "no page". */
export async function fetchDeletionServices(profileUrls: string[]): Promise<ServiceRow[]> {
  const load = async (column: "domain" | "id", values: string[]): Promise<ServiceRow[]> => {
    const rows: ServiceRow[] = [];
    for (let i = 0; i < values.length; i += 100) {
      const { data, error } = await supabase
        .from("services")
        .select(SERVICE_COLUMNS)
        .in(column, values.slice(i, i + 100));
      if (error) throw new Error(`Could not load deletion pages: ${error.message}`);
      rows.push(...((data ?? []) as ServiceRow[]));
    }
    return rows;
  };

  const services = await load("domain", [...new Set(profileUrls.flatMap(candidateDomains))]);
  const known = new Set(services.map((s) => s.id));
  const parents = [...new Set(services.map((s) => s.parent_service_id))].filter(
    (id): id is string => !!id && !known.has(id)
  );
  return [...services, ...(await load("id", parents))];
}
