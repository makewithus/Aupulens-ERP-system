import mongoose from "mongoose";
import connectDB from "@/lib/db";
import Organization from "@/models/admin/Organization";
import User from "@/models/auth/User";
import Plan from "@/models/platform/Plan";
import PlatformInvoice, {
  IPlatformInvoice,
  PLATFORM_INVOICE_STATUS,
} from "@/models/platform/PlatformInvoice";
import { getNextInvoiceNumber } from "@/models/platform/PlatformInvoiceCounter";
import PlatformPayment, { IPlatformPayment } from "@/models/platform/PlatformPayment";
import PlatformSubscription, { IPlatformSubscription } from "@/models/platform/PlatformSubscription";
import { PlanKeyType, PLAN_KEY_LABELS } from "@/lib/constants/statuses";

export interface CreateInvoiceParams {
  tenantId: string;
  paymentId?: string; // MongoDB ObjectId string
  razorpayPaymentId: string;
  razorpayOrderId?: string;
  razorpayInvoiceId?: string;
  subscriptionId?: string;
  planKey: PlanKeyType;
  billingCycle: "monthly" | "yearly";
  amount: number;
  amountPaise: number;
  paidAt?: Date;
  billingPeriodStart?: Date;
  billingPeriodEnd?: Date;
  customerDetails?: {
    name?: string;
    email?: string;
    address?: string;
    gstin?: string;
    state?: string;
  };
}

/**
 * Isolated tax calculation logic.
 * Standard SAC 998311 (Software as a Service).
 * Note: Tax policy is kept isolated; standard Indian GST is 18% (inclusive or exclusive).
 * By default, catalog price is treated as all-inclusive of 18% GST (9% CGST + 9% SGST for Karnataka seller, else 18% IGST).
 */
export function calculateTaxBreakdown(
  totalAmount: number,
  customerState: string = "Karnataka",
  sellerState: string = "Karnataka",
): {
  subtotal: number;
  taxAmount: number;
  taxBreakdown: { cgst?: number; sgst?: number; igst?: number; rate: number };
} {
  const rate = 18; // 18% GST for SaaS services under SAC 998311
  if (totalAmount <= 0) {
    return {
      subtotal: 0,
      taxAmount: 0,
      taxBreakdown: { cgst: 0, sgst: 0, igst: 0, rate: 0 },
    };
  }

  // Back-calculate taxable subtotal from gross amount (gross = subtotal * 1.18)
  const subtotal = Math.round((totalAmount / (1 + rate / 100)) * 100) / 100;
  const taxAmount = Math.round((totalAmount - subtotal) * 100) / 100;

  const isIntraState =
    customerState.trim().toLowerCase() === sellerState.trim().toLowerCase();

  if (isIntraState) {
    const halfTax = Math.round((taxAmount / 2) * 100) / 100;
    return {
      subtotal,
      taxAmount,
      taxBreakdown: {
        cgst: halfTax,
        sgst: Math.round((taxAmount - halfTax) * 100) / 100,
        rate,
      },
    };
  }

  return {
    subtotal,
    taxAmount,
    taxBreakdown: {
      igst: taxAmount,
      rate,
    },
  };
}

/**
 * Supplier particulars come only from verified configuration (PLATFORM_SELLER_*). Without them,
 * sandbox (rzp_test_) invoices are issued as marked specimens; anywhere else issuance is refused.
 */
export function resolveSellerDetails(): {
  details: { name: string; address: string; gstin?: string; pan?: string; sacCode: string };
  state: string;
  sandbox: boolean;
} {
  const env = (k: string) => process.env[k]?.trim() || "";
  const name = env("PLATFORM_SELLER_LEGAL_NAME");
  const address = env("PLATFORM_SELLER_ADDRESS");
  const state = env("PLATFORM_SELLER_STATE");
  const gstin = env("PLATFORM_SELLER_GSTIN");
  const pan = env("PLATFORM_SELLER_PAN");

  if (name && address && state && gstin && pan) {
    return { details: { name, address, gstin, pan, sacCode: "998311" }, state, sandbox: false };
  }
  if (env("RAZORPAY_KEY_ID").startsWith("rzp_test_")) {
    // shortcut: sandbox keeps the Karnataka seller state so tax figures stay comparable; use the configured state once set.
    return {
      details: { name: "SANDBOX SPECIMEN - NOT A TAX INVOICE", address: "Supplier details not configured", sacCode: "998311" },
      state: "Karnataka",
      sandbox: true,
    };
  }
  throw new Error("Supplier legal details (PLATFORM_SELLER_*) are not configured; refusing to issue a tax invoice.");
}

/**
 * Idempotently generates or retrieves an existing PlatformInvoice for a payment.
 * Guarantees durable unique invoice numbers and never creates duplicates for the same payment.
 */
export async function createOrGetPlatformInvoice(
  params: CreateInvoiceParams,
): Promise<IPlatformInvoice> {
  await connectDB();

  // 1. Idempotency check: if invoice already exists for this payment, return it immediately
  const existingInvoice = await PlatformInvoice.findOne({
    razorpayPaymentId: params.razorpayPaymentId,
  });
  if (existingInvoice) {
    return existingInvoice;
  }

  // 2. Fetch tenant organization details (using real `org.settings.*` fields)
  const org = await Organization.findOne({ subdomain: params.tenantId }).lean();
  const settings = org?.settings;
  const formattedAddress = [
    settings?.addressLine1,
    settings?.addressLine2,
    settings?.city,
    settings?.state,
    settings?.pincode,
  ]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join(", ");

  let ownerEmailFallback: string | undefined;
  if (!params.customerDetails?.email && !(org as any)?.contactEmail && org?.ownerUserId && mongoose.connection.readyState === 1) {
    const owner = await User.findById(org.ownerUserId).select("email").lean();
    ownerEmailFallback = owner?.email;
  }

  const customerName = params.customerDetails?.name || org?.name || `Org ${params.tenantId}`;
  const customerEmail =
    params.customerDetails?.email ||
    (org as any)?.contactEmail ||
    ownerEmailFallback ||
    `${params.tenantId}@tenant.aupulens.com`;
  const customerState =
    params.customerDetails?.state || settings?.state || (org as any)?.billingAddress?.state || "Karnataka";
  const customerGstin =
    params.customerDetails?.gstin || settings?.gstin || (org as any)?.gstin;
  const customerAddress =
    params.customerDetails?.address ||
    formattedAddress ||
    (org as any)?.billingAddress?.street ||
    "India";

  // 3. Determine plan display name (prefer DB Plan record when connected)
  let dbPlanName: string | undefined;
  if (mongoose.connection.readyState === 1) {
    const dbPlan = await Plan.findOne({ key: params.planKey }).select("name").lean();
    dbPlanName = dbPlan?.name;
  }
  const planName =
    dbPlanName ||
    PLAN_KEY_LABELS[params.planKey] ||
    params.planKey.charAt(0).toUpperCase() + params.planKey.slice(1);

  // 4. Supplier particulars (throws before an invoice number is consumed) and isolated tax breakdown
  const seller = resolveSellerDetails();
  const { subtotal, taxAmount, taxBreakdown } = calculateTaxBreakdown(
    params.amount,
    customerState,
    seller.state,
  );

  const paidAt = params.paidAt || new Date();
  const billingPeriodStart = params.billingPeriodStart || paidAt;
  const billingPeriodEnd =
    params.billingPeriodEnd ||
    (params.billingCycle === "yearly"
      ? new Date(billingPeriodStart.getTime() + 365 * 24 * 60 * 60 * 1000)
      : new Date(billingPeriodStart.getTime() + 30 * 24 * 60 * 60 * 1000));

  // 5. Generate durable sequential invoice number atomically
  const invoiceNumber = await getNextInvoiceNumber(paidAt.getFullYear());

  // 6. Create durable PlatformInvoice record
  try {
    const invoice = await PlatformInvoice.create({
      invoiceNumber,
      tenantId: params.tenantId,
      subscriptionId: params.subscriptionId,
      paymentId: params.paymentId,
      razorpayPaymentId: params.razorpayPaymentId,
      razorpayInvoiceId: params.razorpayInvoiceId,
      planKey: params.planKey,
      planName,
      billingCycle: params.billingCycle,
      amount: params.amount,
      amountPaise: params.amountPaise,
      subtotal,
      taxAmount,
      taxBreakdown,
      currency: "INR",
      status: PLATFORM_INVOICE_STATUS.PAID,
      billingPeriodStart,
      billingPeriodEnd,
      paidAt,
      customerDetails: {
        name: customerName,
        email: customerEmail,
        address: customerAddress,
        gstin: customerGstin,
        state: customerState,
      },
      sellerDetails: seller.details,
      metadata: seller.sandbox ? { sandbox: true } : {},
    });

    return invoice;
  } catch (err: any) {
    if (err?.code === 11000 || err?.message?.includes("E11000")) {
      // Concurrent creation race: fetch and return existing invoice
      const raced = await PlatformInvoice.findOne({
        razorpayPaymentId: params.razorpayPaymentId,
      });
      if (raced) return raced;
    }
    throw err;
  }
}

/**
 * Returns paginated invoices for a specific tenant.
 */
export async function getTenantInvoices(
  tenantId: string,
  options: { page?: number; limit?: number } = {},
): Promise<{ invoices: IPlatformInvoice[]; total: number }> {
  await connectDB();
  const page = Math.max(1, options.page || 1);
  const limit = Math.min(50, Math.max(1, options.limit || 10));
  const skip = (page - 1) * limit;

  const [invoices, total] = await Promise.all([
    PlatformInvoice.find({ tenantId }).sort({ createdAt: -1 }).skip(skip).limit(limit),
    PlatformInvoice.countDocuments({ tenantId }),
  ]);

  return { invoices, total };
}

/**
 * Retrieves an invoice by ID or invoiceNumber, enforcing tenant isolation.
 */
export async function getInvoiceById(
  idOrNumber: string,
  tenantId?: string,
): Promise<IPlatformInvoice | null> {
  await connectDB();

  const query: Record<string, unknown> = {};
  if (idOrNumber.startsWith("AUP-INV-")) {
    query.invoiceNumber = idOrNumber;
  } else if (mongoose.Types.ObjectId.isValid(idOrNumber)) {
    query._id = idOrNumber;
  } else {
    return null;
  }

  if (tenantId) {
    query.tenantId = tenantId;
  }

  return PlatformInvoice.findOne(query);
}
