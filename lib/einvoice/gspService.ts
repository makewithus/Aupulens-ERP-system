// Clean-interface wrapper around the external NIC/GSP e-invoicing network calls.
// COR-24: without GSP_API_URL and GSP_API_KEY the service refuses: it never accepts credentials it can't check and never
// returns an IRN. With them it calls the HTTP GSP adapter; setGspService plugs in another client.
import { hasEnvGspConfig, httpGspAdapter } from "@/lib/country-packs/gsp/http";
import type { GspAdapterContext } from "@/lib/country-packs/gsp/types";

export interface GspCredentialsInput {
  provider: string;
  username: string;
  password: string;
}

export interface GspValidationResult {
  ok: boolean;
  error?: string;
}

export interface GenerateEinvoiceInput {
  docId: string;
  invoiceNumber: string;
  /** YYYY-MM-DD, the invoice's own date. */
  invoiceDate: string;
  sellerGstin?: string;
  buyerGstin?: string;
  /** Rupees. */
  totalAmount: number;
  taxAmount: number;
}

export interface GenerateEinvoiceResult {
  ok: boolean;
  irn?: string;
  ackNo?: string;
  ackDate?: Date;
  error?: string;
}

export interface GspService {
  validateCredentials(credentials: GspCredentialsInput): Promise<GspValidationResult>;
  generateEinvoice(
    credentials: GspCredentialsInput,
    invoice: GenerateEinvoiceInput,
  ): Promise<GenerateEinvoiceResult>;
}

export const GSP_NOT_CONNECTED_MESSAGE = "E-invoicing is not connected to a GST Suvidha Provider (GSP) yet, so no IRN can be generated. Generate it on the e-invoice portal until a GSP is set up.";

class NoGspService implements GspService {
  async validateCredentials(): Promise<GspValidationResult> {
    return { ok: false, error: GSP_NOT_CONNECTED_MESSAGE };
  }
  async generateEinvoice(): Promise<GenerateEinvoiceResult> {
    return { ok: false, error: GSP_NOT_CONNECTED_MESSAGE };
  }
}

const httpContext = (c: GspCredentialsInput, gstin?: string): GspAdapterContext => ({
  tenantId: "",
  provider: c.provider,
  mode: "live",
  credentials: { username: c.username, password: c.password, gstin: process.env.GSP_GSTIN?.trim() || gstin, endpointUrl: process.env.GSP_API_URL },
});

class HttpGspService implements GspService {
  async validateCredentials(credentials: GspCredentialsInput): Promise<GspValidationResult> {
    return httpGspAdapter.validateCredentials(httpContext(credentials));
  }
  async generateEinvoice(credentials: GspCredentialsInput, invoice: GenerateEinvoiceInput): Promise<GenerateEinvoiceResult> {
    if (!invoice.sellerGstin) return { ok: false, error: "Add your company's GSTIN in settings before generating an IRN." };
    try {
      const res = await httpGspAdapter.generateIrn(httpContext(credentials, invoice.sellerGstin), {
        docId: invoice.docId,
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.invoiceDate,
        sellerGstin: invoice.sellerGstin,
        ...(invoice.buyerGstin ? { buyerGstin: invoice.buyerGstin } : {}),
        totalAmountMinor: Math.round(invoice.totalAmount * 100),
        taxAmountMinor: Math.round(invoice.taxAmount * 100),
      });
      const ackDate = new Date(res.ackDate);
      return { ok: true, irn: res.irn, ackNo: res.ackNo || undefined, ackDate: Number.isNaN(ackDate.getTime()) ? undefined : ackDate };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "GSP e-invoice request failed." };
    }
  }
}

const envGspService = new HttpGspService();
const noGspService = new NoGspService();
let gspService: GspService | null = null;

export function getGspService(): GspService {
  if (gspService) return gspService;
  return hasEnvGspConfig() ? envGspService : noGspService;
}

/** False while no real GSP client is plugged in or configured via GSP_API_URL + GSP_API_KEY. */
export const isGspAvailable = () => !(getGspService() instanceof NoGspService);

export function setGspService(service: GspService | null) {
  gspService = service;
}
