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
 * COR-24 / PLT-02: Provider-agnostic HTTP GSP adapter driven by per-tenant `GspConfig`
 * (`endpointUrl`, `gstin`, `username`, decrypted `encryptedSecret`) or env fallbacks
 * (`GSP_API_URL`, `GSP_API_KEY`, `GSP_GSTIN`).
 *
 * Expected REST contract on `endpointUrl` / `GSP_API_URL`:
 *   POST /auth/test          -> { ok: boolean, error?: string } (or HTTP 2xx)
 *   GET  /gstin/:gstin       -> { gstin?, legalName, tradeName?, status?, address? }
 *   POST /irn                -> { irn, ackNo, ackDate, signedQrCode? }
 *   POST /irn/cancel         -> { irn, cancelDate? }
 *   POST /ewb                -> { ewbNo, ewbDate?, validUpto? }
 *   POST /ewb/cancel         -> { ewbNo, cancelDate? }
 *
 * Never fabricates IRNs or falls back to sandbox responses.
 */

const REQUEST_TIMEOUT_MS = 10_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

const trimUrl = (url: string | undefined) => (url ?? "").trim().replace(/\/+$/, "");

export function hasEnvGspConfig(): boolean {
  return Boolean(trimUrl(process.env.GSP_API_URL) && process.env.GSP_API_KEY?.trim());
}

function resolveBaseUrl(ctx: GspAdapterContext): string {
  const raw = trimUrl(ctx.credentials?.endpointUrl) || trimUrl(process.env.GSP_API_URL);
  if (!raw) throw new Error("GSP endpoint URL is not configured (set GspConfig.endpointUrl or GSP_API_URL).");
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid GSP endpoint URL.");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && LOCAL_HOSTS.has(parsed.hostname))) {
    throw new Error("The GSP endpoint URL must use https.");
  }
  if (parsed.search || parsed.hash || parsed.username) throw new Error("The GSP endpoint URL must not carry a query or credentials.");
  return raw;
}

function buildHeaders(ctx: GspAdapterContext, baseUrl: string): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  // The platform's key and GSTIN go only to the platform's own GSP, never to an endpoint a company set for itself.
  const platform = baseUrl === trimUrl(process.env.GSP_API_URL);
  const platformKey = platform ? process.env.GSP_API_KEY?.trim() : undefined;
  const secret = ctx.credentials?.password || platformKey;
  if (secret) headers.Authorization = `Bearer ${secret}`;
  if (platformKey) headers["x-api-key"] = platformKey;
  const gstin = ctx.credentials?.gstin || (platform ? process.env.GSP_GSTIN?.trim() : undefined);
  if (gstin) headers["x-gstin"] = gstin;
  if (ctx.credentials?.username) headers["x-username"] = ctx.credentials.username;
  return headers;
}

async function gspRequest<T>(ctx: GspAdapterContext, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const baseUrl = resolveBaseUrl(ctx);
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: buildHeaders(ctx, baseUrl),
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      redirect: "error", // a redirect would carry x-api-key to another host
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch {
    throw new Error("The GSP did not answer.");
  }
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new Error(res.ok ? "GSP returned non-JSON response." : `GSP HTTP ${res.status}`);
    }
  }
  if (!res.ok || json?.ok === false || json?.success === false || json?.error) {
    const message = [json?.error?.message, json?.error, json?.message].find((m) => typeof m === "string" && m);
    throw new Error(message ?? (res.ok ? "The GSP refused the request." : `GSP HTTP ${res.status}`));
  }
  return (json ?? {}) as T;
}

export class HttpGspAdapter implements GspAdapter {
  readonly id = "http";

  async validateCredentials(ctx: GspAdapterContext): Promise<{ ok: boolean; error?: string }> {
    try {
      await gspRequest(ctx, "POST", "/auth/test", {
        provider: ctx.provider,
        username: ctx.credentials?.username,
        gstin: ctx.credentials?.gstin,
      });
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message || "Could not verify GSP credentials." };
    }
  }

  async lookupGstin(ctx: GspAdapterContext, rawGstin: string): Promise<GstinTaxpayerProfile> {
    const check = validateGstin(rawGstin);
    if (!check.ok) throw new Error(check.error || "Invalid GSTIN");
    const gstin = check.gstin;
    const data = await gspRequest<any>(ctx, "GET", `/gstin/${encodeURIComponent(gstin)}`);
    const row = data?.data ?? data?.taxpayerInfo ?? data;
    const legalName = String(row?.legalName ?? row?.lgnm ?? "").trim();
    if (!legalName) throw new Error("GSP returned no taxpayer legal name.");
    if (row?.gstin && String(row.gstin).toUpperCase() !== gstin) throw new Error("GSP answered for a different GSTIN.");
    const rawStatus = String(row?.status ?? row?.sts ?? "").toLowerCase();
    const status = (["active", "cancelled", "suspended"] as const).find((s) => rawStatus.startsWith(s));
    if (!status) throw new Error("GSP returned no usable GSTIN status.");
    const stateCode = gstin.slice(0, 2);
    const pan = gstin.slice(2, 12);
    return {
      gstin,
      stateCode,
      pan,
      entityType: String(row?.entityType || "Other"),
      isCompany: pan[3] !== "P",
      legalName,
      tradeName: row?.tradeName ?? row?.tradeNam ?? undefined,
      status,
      address: row?.address ?? { state: GST_STATE_CODES[stateCode] ?? stateCode },
    };
  }

  async generateIrn(ctx: GspAdapterContext, payload: GenerateIrnPayload): Promise<GenerateIrnOutput> {
    const own = ctx.credentials?.gstin;
    if (own && own.toUpperCase() !== payload.sellerGstin.toUpperCase()) {
      throw new Error(`The GSP is set up for GSTIN ${own}, not for this invoice's seller GSTIN ${payload.sellerGstin}.`);
    }
    const res = await gspRequest<any>(ctx, "POST", "/irn", payload);
    const irn = String(res?.irn ?? "").trim();
    if (!/^[0-9a-f]{64}$/i.test(irn)) throw new Error("The GSP returned no valid IRN.");
    // What the GSP left out stays blank: a date or number made up here would look registered.
    return { irn, ackNo: String(res.ackNo ?? ""), ackDate: String(res.ackDate ?? ""), signedQrCode: String(res.signedQrCode ?? "") };
  }

  async cancelIrn(ctx: GspAdapterContext, payload: CancelIrnPayload): Promise<CancelIrnOutput> {
    const res = await gspRequest<any>(ctx, "POST", "/irn/cancel", payload);
    if (String(res?.irn ?? "") !== payload.irn) throw new Error("The GSP did not confirm the IRN cancellation.");
    return { irn: payload.irn, cancelDate: String(res.cancelDate ?? "") };
  }

  async generateEwayBill(ctx: GspAdapterContext, payload: GenerateEwayBillPayload): Promise<GenerateEwayBillOutput> {
    const res = await gspRequest<any>(ctx, "POST", "/ewb", payload);
    const ewbNo = String(res?.ewbNo ?? "").trim();
    if (!/^\d{12}$/.test(ewbNo)) throw new Error("The GSP returned no valid e-way bill number.");
    return { ewbNo, ewbDate: String(res.ewbDate ?? ""), validUpto: String(res.validUpto ?? "") };
  }

  async cancelEwayBill(ctx: GspAdapterContext, payload: CancelEwayBillPayload): Promise<CancelEwayBillOutput> {
    const res = await gspRequest<any>(ctx, "POST", "/ewb/cancel", payload);
    if (String(res?.ewbNo ?? "") !== payload.ewbNo) throw new Error("The GSP did not confirm the e-way bill cancellation.");
    return { ewbNo: payload.ewbNo, cancelDate: String(res.cancelDate ?? "") };
  }
}

export const httpGspAdapter = new HttpGspAdapter();

