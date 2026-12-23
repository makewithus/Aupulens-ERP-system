// Clean-interface wrapper around the external NIC/GSP e-invoicing network calls.
// COR-24: no GSP client is built yet, so the default service refuses. It never accepts credentials it can't check and
// never returns an IRN: a real client is plugged in with setGspService.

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
  invoiceNumber: string;
  totalAmount: number;
  // Real integration will also need seller/buyer GSTIN, line items, HSN codes, etc.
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

let gspService: GspService = new NoGspService();

export function getGspService(): GspService {
  return gspService;
}

/** False while no real GSP client is plugged in. */
export const isGspAvailable = () => !(gspService instanceof NoGspService);

export function setGspService(service: GspService | null) {
  gspService = service ?? new NoGspService();
}
