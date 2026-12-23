/**
 * INT-07 outbound references (§64.7 key 1): every payment request Aupulens creates (payment link, UPI intent,
 * invoice payment request) carries the Aupulens invoice id, so the payment that comes back matches its invoice
 * by key, never by guessing (AC-INT-07a). `invoiceRefNotes` (sdk.ts, pure) is the only way connectors build their
 * notes, and `assertInvoiceRef` refuses an outbound request without it. `createInvoicePaymentLink` is the server path that
 * creates a link for an invoice through a connection's connector. Server only.
 */
import mongoose from "mongoose";
import Connection from "@/models/shared/Connection";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import { resolveCredentials } from "@/lib/integrations/connectionService";
import { normalizeCurrency } from "@/lib/accounting/fxRate";
import { getPack } from "@/lib/country-packs/loader";
import { getConnectConnector } from "./connectors";
import { OutboundRefError } from "./sdk";

export { INVOICE_REF_KEY, OutboundRefError, invoiceRefNotes, assertInvoiceRef } from "./sdk";

/** Creates a payment link for the invoice's open amount through the connection (Razorpay today). */
export async function createInvoicePaymentLink(tenantId: string, connectionId: string, invoiceId: string, opts: { attempt?: number } = {}) {
  const [conn, invoice] = await Promise.all([
    Connection.findOne({ _id: connectionId, tenantId }),
    mongoose.isValidObjectId(invoiceId) ? SalesInvoice.findOne({ _id: invoiceId, tenantId }, "number totalAmount payments status currencyId").lean<{ _id: unknown; number: string; totalAmount: number; payments?: Array<{ amount: number }>; status: string; currencyId?: string }>() : null,
  ]);
  if (!conn) throw new OutboundRefError("Connection not found.");
  if (!invoice) throw new OutboundRefError("Invoice not found.");
  if (normalizeCurrency(invoice.currencyId) !== "INR") throw new OutboundRefError(`Invoice ${invoice.number} is in ${invoice.currencyId}; payment links are for rupee invoices only.`);
  const connector = getConnectConnector(conn.connectorId);
  if (!connector?.act || !connector.manifest.capabilities.includes("payment_links.write")) throw new OutboundRefError(`${conn.connectorId} cannot create payment links.`);
  const paidMinor = (invoice.payments ?? []).reduce((s, p) => s + Math.round(Number(p.amount || 0) * 100), 0);
  const dueMinor = Math.round(Number(invoice.totalAmount || 0) * 100) - paidMinor;
  if (dueMinor <= 0) throw new OutboundRefError(`Invoice ${invoice.number} has nothing left to pay.`);
  return connector.act(
    { tenantId, entityId: conn.entityId, connectionId, credentials: await resolveCredentials(conn) },
    // The idempotency key is also the provider's reference_id: one link per invoice and attempt.
    { action: "payment_links.create", idempotencyKey: `inv-${String(invoice._id)}-${opts.attempt ?? 1}`, input: { invoiceId: String(invoice._id), invoiceNumber: invoice.number, amountMinor: dueMinor, currency: (await getPack(tenantId)).pack.presentation.currency } },
  );
}
