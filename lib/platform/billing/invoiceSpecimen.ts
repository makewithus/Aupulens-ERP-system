// 29AABCA1234F1Z5 is the fabricated GSTIN stored on invoices issued before supplier details were configurable.
const PLACEHOLDER_GSTIN = "29AABCA1234F1Z5";

/** Without verified supplier particulars an invoice is a specimen, never a tax invoice. */
export function isSpecimenInvoice(invoice: {
  metadata?: unknown;
  sellerDetails?: { gstin?: string | null } | null;
}): boolean {
  const gstin = invoice.sellerDetails?.gstin;
  return (invoice.metadata as { sandbox?: boolean } | undefined)?.sandbox === true || !gstin || gstin === PLACEHOLDER_GSTIN;
}
