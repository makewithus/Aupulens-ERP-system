/** Email intake helpers shared by Gmail and Outlook Tier-1 connectors (XINT-02, XINT-03, XINT-04). */
export const SHARED_MAILBOX_PREFIXES = ["bills@", "ap@", "sales@", "support@", "accounts@"] as const;

export function detectMailboxRole(recipient: unknown): "bills" | "sales" | "support" | "other" {
  const addr = String(recipient ?? "").toLowerCase();
  if (/^(?:.*<)?(?:bills|ap|accounts)(?:\+[^@>]*)?@/i.test(addr)) return "bills";
  if (/^(?:.*<)?sales(?:\+[^@>]*)?@/i.test(addr)) return "sales";
  if (/^(?:.*<)?support(?:\+[^@>]*)?@/i.test(addr)) return "support";
  return "other";
}

export function extractEmailAddress(raw: unknown): string {
  const s = String(raw ?? "").trim().toLowerCase();
  const angle = s.match(/<([^>\s]+@[^>\s]+)>/);
  if (angle?.[1]) return angle[1];
  const bare = s.match(/([^\s<>]+@[^\s<>]+)/);
  return bare?.[1] ?? "";
}

/**
 * AC-XINT-02b: Only ingest messages matching known CRM/vendor contact addresses OR addressed to a workspace
 * shared mailbox (`bills@`, `sales@`, `support@`, `ap@`). Unrelated personal email is ignored before storage.
 */
export function isBusinessRelevantEmail(
  msg: { from?: unknown; to?: unknown; unrelatedPersonal?: unknown; matchedPartyId?: unknown },
  knownAddresses: string[] = [],
): boolean {
  if (msg.unrelatedPersonal === true) return false;
  if (msg.matchedPartyId) return true;
  const toAddr = extractEmailAddress(msg.to);
  if (detectMailboxRole(toAddr) !== "other") return true;
  if (knownAddresses.length === 0) return Boolean(toAddr || extractEmailAddress(msg.from));
  const set = new Set(knownAddresses.map((x) => x.trim().toLowerCase()).filter(Boolean));
  const fromAddr = extractEmailAddress(msg.from);
  return set.has(fromAddr) || set.has(toAddr);
}
