import crypto from "node:crypto";
import { GST_STATE_CODES } from "@/lib/constants/indianStates";
import { validateGstin } from "@/lib/sales/gstinLookup";
import type {
  CancelEwayBillOutput,
  CancelEwayBillPayload,
  CancelIrnOutput,
  CancelIrnPayload,
  GenerateEwayBillOutput,
  GenerateEwayBillPayload,
  GenerateIrnOutput,
  GenerateIrnPayload,
  GspAdapter,
  GspAdapterContext,
  GstinTaxpayerProfile,
} from "./types";

/**
 * PLT-02 (CM03 p. 5): Deterministic sandbox GSP adapter for local testing and non-live environments.
 * Zero external network calls and zero non-deterministic PRNGs.
 */

const PAN_HOLDER: Record<string, string> = {
  C: "Company",
  P: "Individual",
  H: "HUF",
  F: "Firm / LLP",
  A: "Association of Persons",
  B: "Body of Individuals",
  G: "Government",
  J: "Artificial Juridical Person",
  L: "Local Authority",
  T: "Trust",
};

function hexDigest(seed: string): string {
  return crypto.createHash("sha256").update(seed).digest("hex");
}

function numericDigest(seed: string, length: number): string {
  const buf = crypto.createHash("sha256").update(seed).digest();
  let digits = "";
  for (let i = 0; digits.length < length; i++) {
    digits += String(buf[i % buf.length]).padStart(3, "0");
  }
  return digits.slice(0, length);
}

export class SandboxGspAdapter implements GspAdapter {
  readonly id = "sandbox";

  async lookupGstin(_ctx: GspAdapterContext, rawGstin: string): Promise<GstinTaxpayerProfile> {
    const check = validateGstin(rawGstin);
    if (!check.ok) {
      throw new Error(check.error || "Invalid GSTIN");
    }
    const gstin = check.gstin;
    const stateCode = gstin.slice(0, 2);
    const pan = gstin.slice(2, 12);
    const entityType = PAN_HOLDER[pan[3]] ?? "Other";
    const isCompany = pan[3] === "C" || pan[3] === "F";
    const stateName = GST_STATE_CODES[stateCode] ?? stateCode;

    return {
      gstin,
      stateCode,
      pan,
      entityType,
      isCompany,
      legalName: `Sandbox Registered Taxpayer (${pan})`,
      tradeName: `Taxpayer ${gstin.slice(0, 8)}`,
      status: "active",
      address: {
        state: stateName,
      },
    };
  }

  async generateIrn(ctx: GspAdapterContext, payload: GenerateIrnPayload): Promise<GenerateIrnOutput> {
    const irn = hexDigest(`${ctx.tenantId}:${payload.docId}:${payload.sellerGstin}:${payload.invoiceNumber}`);
    const ackNo = numericDigest(`ack:${ctx.tenantId}:${payload.docId}`, 15);
    const ackDate = new Date().toISOString();
    return {
      irn,
      ackNo,
      ackDate,
      signedQrCode: `SANDBOX.QR.${irn.slice(0, 24)}`,
    };
  }

  async cancelIrn(_ctx: GspAdapterContext, payload: CancelIrnPayload): Promise<CancelIrnOutput> {
    return {
      irn: payload.irn,
      cancelDate: new Date().toISOString(),
    };
  }

  async generateEwayBill(ctx: GspAdapterContext, payload: GenerateEwayBillPayload): Promise<GenerateEwayBillOutput> {
    const ewbNo = numericDigest(`ewb:${ctx.tenantId}:${payload.docId}:${payload.invoiceNumber}`, 12);
    const now = Date.now();
    const days = Math.max(1, Math.ceil((payload.distanceKm || 100) / 200));
    return {
      ewbNo,
      ewbDate: new Date(now).toISOString(),
      validUpto: new Date(now + days * 24 * 60 * 60 * 1000).toISOString(),
    };
  }

  async cancelEwayBill(_ctx: GspAdapterContext, payload: CancelEwayBillPayload): Promise<CancelEwayBillOutput> {
    return {
      ewbNo: payload.ewbNo,
      cancelDate: new Date().toISOString(),
    };
  }
}

export const sandboxGspAdapter = new SandboxGspAdapter();

