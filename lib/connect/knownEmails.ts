/**
 * Server-side address book for the email connectors (AC-XINT-02b): the tenant's Party, Lead and Employee emails.
 * Ingress and poll pass the result to the connector, so a delivery can never vouch for itself. Server only.
 */
import Party from "@/models/shared/Party";
import Lead from "@/models/legacy/Lead";
import Employee from "@/models/hr/Employee";

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MAX_CANDIDATES = 500;

/** Lower-cased addresses in a raw body, capped so a huge delivery cannot blow up the lookup. */
export function candidateAddresses(body: string): string[] {
  return [...new Set((body.match(EMAIL_RE) ?? []).map((e) => e.toLowerCase()))].slice(0, MAX_CANDIDATES);
}

/** Which of `candidates` belong to the tenant; with no candidates (a poll), every known address. */
export async function knownEmailAddresses(tenantId: string, candidates?: string[]): Promise<string[]> {
  if (candidates && !candidates.length) return [];
  const inList = (field: string) => (candidates ? { [field]: { $in: candidates } } : { [field]: { $type: "string" } });
  // shortcut: a poll loads every distinct address; page it if a tenant's address book outgrows memory.
  const [primary, contacts, leads, employees] = await Promise.all([
    Party.distinct("emailPrimary", { tenantId, ...inList("emailPrimary") }),
    Party.distinct("contacts.email", { tenantId, ...inList("contacts.email") }),
    Lead.distinct("email", { tenantId, ...inList("email") }),
    Employee.distinct("email", { tenantId, ...inList("email") }),
  ]);
  const all = [...primary, ...contacts, ...leads, ...employees].filter((e): e is string => typeof e === "string" && e.length > 0).map((e) => e.toLowerCase());
  return candidates ? all.filter((e) => candidates.includes(e)) : [...new Set(all)];
}
