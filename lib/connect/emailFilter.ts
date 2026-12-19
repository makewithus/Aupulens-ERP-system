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

/** Personal, HR and legal mail never enters Aupulens, even when a known party sent it (AC-XINT-02b). */
const BLOCKED_LOCAL_PARTS = /^(?:hr|people|payroll|careers|jobs|recruit(?:ment|ing)?|legal|counsel|compliance-legal|personal|private|medical)(?:\+[^@]*)?@/i;
const BLOCKED_SUBJECT = /\b(?:pay ?slip|salary slip|offer letter|appointment letter|resignation|termination|appraisal|legal notice|lawsuit|litigation|medical|personal and confidential|strictly confidential)\b/i;

export function isBlockedEmail(msg: { from?: unknown; to?: unknown; subject?: unknown }): boolean {
  return BLOCKED_LOCAL_PARTS.test(extractEmailAddress(msg.to)) || BLOCKED_LOCAL_PARTS.test(extractEmailAddress(msg.from)) || BLOCKED_SUBJECT.test(String(msg.subject ?? ""));
}

/**
 * AC-XINT-02b: ingest only mail addressed to a workspace shared mailbox (`bills@`, `sales@`, `support@`, `ap@`)
 * or exchanged with an address the server resolved from the tenant's parties, leads and employees. Payload fields
 * (`knownAddresses`, `matchedPartyId`) are never trusted; with no known addresses only shared mailboxes pass.
 */
export function isBusinessRelevantEmail(msg: { from?: unknown; to?: unknown; subject?: unknown; unrelatedPersonal?: unknown }, knownAddresses: string[] = []): boolean {
  if (msg.unrelatedPersonal === true || isBlockedEmail(msg)) return false;
  const toAddr = extractEmailAddress(msg.to);
  if (detectMailboxRole(toAddr) !== "other") return true;
  if (knownAddresses.length === 0) return false;
  const set = new Set(knownAddresses.map((x) => x.trim().toLowerCase()).filter(Boolean));
  return set.has(extractEmailAddress(msg.from)) || set.has(toAddr);
}
