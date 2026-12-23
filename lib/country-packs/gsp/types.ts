/**
 * PLT-02 (CM03 pp. 5, 33): India country-pack GSP adapter contract (`GspAdapter`).
 */

export interface GspAdapterContext {
  tenantId: string;
  provider: string;
  mode: "sandbox" | "live";
  credentials?: {
    gstin?: string;
    username?: string;
    password?: string;
    endpointUrl?: string;
  };
}

export interface GstinTaxpayerProfile {
  gstin: string;
  stateCode: string;
  pan: string;
  entityType: string;
  isCompany: boolean;
  legalName: string;
  tradeName?: string;
  status: "active" | "cancelled" | "suspended" | "unverified";
  address: {
    street?: string;
    city?: string;
    state?: string;
    zip?: string;
  };
}

export interface GenerateIrnPayload {
  docId: string;
  invoiceNumber: string;
  invoiceDate: string;
  sellerGstin: string;
  buyerGstin?: string;
  totalAmountMinor: number;
  taxAmountMinor: number;
}

export interface GenerateIrnOutput {
  irn: string;
  ackNo: string;
  ackDate: string;
  signedQrCode: string;
}

export interface CancelIrnPayload {
  docId: string;
  irn: string;
  reasonCode: string;
  remarks?: string;
}

export interface CancelIrnOutput {
  irn: string;
  cancelDate: string;
}

export interface GenerateEwayBillPayload {
  docId: string;
  irn?: string;
  invoiceNumber: string;
  fromPincode: string;
  toPincode: string;
  distanceKm: number;
  transportMode: "road" | "rail" | "air" | "ship";
  vehicleNumber?: string;
}

export interface GenerateEwayBillOutput {
  ewbNo: string;
  ewbDate: string;
  validUpto: string;
}

export interface CancelEwayBillPayload {
  docId: string;
  ewbNo: string;
  reasonCode: string;
  remarks?: string;
}

export interface CancelEwayBillOutput {
  ewbNo: string;
  cancelDate: string;
}

export interface GspAdapter {
  readonly id: string;
  lookupGstin(ctx: GspAdapterContext, gstin: string): Promise<GstinTaxpayerProfile>;
  generateIrn(ctx: GspAdapterContext, payload: GenerateIrnPayload): Promise<GenerateIrnOutput>;
  cancelIrn(ctx: GspAdapterContext, payload: CancelIrnPayload): Promise<CancelIrnOutput>;
  generateEwayBill(ctx: GspAdapterContext, payload: GenerateEwayBillPayload): Promise<GenerateEwayBillOutput>;
  cancelEwayBill(ctx: GspAdapterContext, payload: CancelEwayBillPayload): Promise<CancelEwayBillOutput>;
}

