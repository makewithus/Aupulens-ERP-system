import Customer from "@/models/sales/Customer";
import { customerName, escapeRegex } from "@/lib/ai/erpQuery";

const digits10 = (s: unknown) => String(s ?? "").replace(/\D/g, "").slice(-10);
/** Name compared loosely: case, punctuation and company suffixes ignored ("Sunrise Exports Pvt. Ltd." = "sunrise exports"). */
const normName = (s: unknown) => String(s ?? "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ")
  .replace(/\b(pvt|private|ltd|limited|llp|inc|co|company|the)\b/g, " ").replace(/\s+/g, " ").trim();

export interface CustomerMatch {
  /** One readable line for the user: name, email, phone, GSTIN and why it matched. Never an internal id. */
  line: string;
  /** Same name only, while the new request's email/phone/GSTIN differ from this record's: a different customer. */
  differs: boolean;
}

/**
 * Likely existing customers in ONE workspace for a create request. Email, phone and GSTIN are strong signals (same
 * customer); an equal name is only a warning signal. Same rule family as the customer list's "Duplicate Customers"
 * view (lib/sales/customerViews.server.ts). Read-only.
 */
export async function findCustomerDuplicates(input: { name?: unknown; email?: unknown; phone?: unknown; mobile?: unknown; gstin?: unknown }, tenantId: string): Promise<CustomerMatch[]> {
  const email = String(input.email ?? "").trim().toLowerCase();
  const phone = digits10(input.phone || input.mobile);
  const gstin = String(input.gstin ?? "").trim().toUpperCase();
  const name = normName(input.name);
  const or: Record<string, unknown>[] = [];
  if (email) or.push({ "contact_details.email": { $regex: `^${escapeRegex(email)}$`, $options: "i" } });
  if (phone.length === 10) {
    const rx = `${phone.split("").join("\\D*")}$`; // digits only, tolerant of spaces, dashes and a +91 prefix
    or.push({ "contact_details.phone": { $regex: rx } }, { "contact_details.mobile": { $regex: rx } });
  }
  if (gstin) or.push({ gstin: { $regex: `^${escapeRegex(gstin)}$`, $options: "i" } });
  const firstWord = name.split(" ")[0];
  if (firstWord) for (const f of ["header.name", "header.displayName", "header.companyName"]) or.push({ [f]: { $regex: escapeRegex(firstWord), $options: "i" } });
  if (!or.length) return [];

  const candidates = await Customer.find({ tenantId, $or: or }).select("header contact_details gstin").limit(50).maxTimeMS(5000).lean<any[]>();
  return candidates.flatMap((c) => {
    const cEmail = String(c.contact_details?.email ?? "").toLowerCase();
    const cPhones = [c.contact_details?.phone, c.contact_details?.mobile].map(digits10).filter((p) => p.length === 10);
    const cGstin = String(c.gstin ?? "").toUpperCase();
    const strong = email && cEmail === email ? "same email" : phone.length === 10 && cPhones.includes(phone) ? "same phone" : gstin && cGstin === gstin ? "same GSTIN" : undefined;
    const sameName = [c.header?.name, c.header?.displayName, c.header?.companyName].some((n) => n && normName(n) === name);
    if (!strong && !sameName) return [];
    const differs = !strong && Boolean((email && cEmail && cEmail !== email) || (phone.length === 10 && cPhones.length && !cPhones.includes(phone)) || (gstin && cGstin && cGstin !== gstin));
    const contact = [c.contact_details?.email, c.contact_details?.phone || c.contact_details?.mobile, c.gstin && `GSTIN ${c.gstin}`].filter(Boolean).join(", ");
    return [{ line: `- ${customerName(c)}${contact ? `, ${contact}` : ""} (${strong ?? "same name"})`, differs }];
  });
}
