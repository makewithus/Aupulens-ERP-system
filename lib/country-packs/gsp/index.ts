import GspConfig from "@/models/sales/GspConfig";
import GstinCache from "@/models/sales/GstinCache";
import GspCallLog, { type GspOperation } from "@/models/sales/GspCallLog";
import { lookupGstin, validateGstin } from "@/lib/sales/gstinLookup";
import { sandboxGspAdapter } from "./sandbox";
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
 * PLT-02 (CM03 pp. 5, 33): Country-pack GSP service with 24h GSTIN cache and per-document idempotency logs.
 */

export const GSTIN_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export class GspValidationError extends Error {
  readonly status = 422;
  readonly code = "GSTIN_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "GspValidationError";
  }
}

/** COR-24: no GSP that can register this document. Nothing is generated, stored or replayed. */
export class GspNotConnectedError extends Error {
  readonly status = 422;
  readonly code = "GSP_NOT_CONNECTED";
  constructor() {
    super("E-invoicing is not connected to a GST Suvidha Provider (GSP) for this company, so no IRN or e-way bill can be generated.");
    this.name = "GspNotConnectedError";
  }
}

const ADAPTERS = new Map<string, GspAdapter>([["sandbox", sandboxGspAdapter]]);

export function registerGspAdapter(adapter: GspAdapter): void {
  ADAPTERS.set(adapter.id, adapter);
}

let testOverrideAdapter: GspAdapter | null = null;
export function setGspAdapterOverride(adapter: GspAdapter | null): void {
  testOverrideAdapter = adapter;
}

export async function resolveGspRuntime(tenantId: string): Promise<{ adapter: GspAdapter; ctx: GspAdapterContext }> {
  if (testOverrideAdapter) {
    return {
      adapter: testOverrideAdapter,
      ctx: { tenantId, provider: testOverrideAdapter.id, mode: "sandbox" },
    };
  }
  const cfg = await GspConfig.findOne({ tenantId }).lean();
  const providerId = cfg?.provider ?? "sandbox";
  const adapter = ADAPTERS.get(providerId) ?? sandboxGspAdapter;
  return {
    adapter,
    ctx: {
      tenantId,
      provider: adapter.id,
      mode: cfg?.mode ?? "sandbox",
      credentials: cfg
        ? { gstin: cfg.gstin, username: cfg.username, endpointUrl: cfg.endpointUrl }
        : undefined,
    },
  };
}

/**
 * The adapter for IRNs and e-way bills. The sandbox makes its numbers up, so it runs only for a company set to it on
 * purpose (`gsp_config` provider "sandbox", mode "sandbox"); there is no silent fallback to it.
 */
async function resolveDocumentGsp(tenantId: string): Promise<{ adapter: GspAdapter; ctx: GspAdapterContext }> {
  if (!testOverrideAdapter) {
    const cfg = await GspConfig.findOne({ tenantId, enabled: { $ne: false } }).select("provider mode").lean();
    if (!cfg || !ADAPTERS.has(cfg.provider) || (cfg.provider === "sandbox" && cfg.mode !== "sandbox")) throw new GspNotConnectedError();
  }
  return resolveGspRuntime(tenantId);
}

export async function lookupGstinCached(
  tenantId: string,
  rawGstin: string,
  opts: { now?: Date; forceRefresh?: boolean; adapter?: GspAdapter } = {},
): Promise<{ cached: boolean; live?: boolean; profile: GstinTaxpayerProfile }> {
  const check = validateGstin(rawGstin);
  if (!check.ok) {
    throw new GspValidationError(check.error || "Invalid GSTIN format or checksum");
  }
  const gstin = check.gstin;
  const now = opts.now ?? new Date();

  let runtime: { adapter: GspAdapter; ctx: GspAdapterContext } | null = null;
  if (opts.adapter) {
    runtime = { adapter: opts.adapter, ctx: { tenantId, provider: opts.adapter.id, mode: "sandbox" } };
  } else if (testOverrideAdapter) {
    runtime = { adapter: testOverrideAdapter, ctx: { tenantId, provider: testOverrideAdapter.id, mode: "sandbox" } };
  } else {
    const cfg = await GspConfig.findOne({ tenantId, enabled: { $ne: false } }).select("provider mode").lean();
    if (cfg && ADAPTERS.has(cfg.provider) && (cfg.provider !== "sandbox" || cfg.mode === "sandbox")) {
      runtime = await resolveGspRuntime(tenantId);
    }
  }

  // Test answers are stored as "sandbox" and reused only while a test GSP is set up on purpose.
  const testMode = runtime !== null && runtime.ctx.mode !== "live";

  if (!opts.forceRefresh) {
    const existing = await GstinCache.findOne({
      tenantId,
      gstin,
      expiresAt: { $gt: now },
      ...(testMode ? {} : { sourceProvider: { $ne: "sandbox" } }),
    }).lean();

    if (existing) {
      return {
        cached: true,
        live: existing.sourceProvider !== "sandbox",
        profile: {
          gstin: existing.gstin,
          stateCode: existing.stateCode,
          pan: existing.pan,
          entityType: existing.entityType,
          isCompany: existing.isCompany,
          legalName: existing.legalName,
          tradeName: existing.tradeName,
          status: existing.status,
          address: existing.address ?? {},
        },
      };
    }
  }

  // COR-24 / §61.14: never silently fall back to sandbox placeholder names when no GSP is configured.
  if (!runtime) {
    const res = await lookupGstin(gstin);
    if (!res.ok || !res.data) {
      throw new GspValidationError(res.error || "Invalid GSTIN format or checksum");
    }
    const rawStatus = (res.data.status || "").toLowerCase();
    const liveStatus: "active" | "cancelled" | "suspended" =
      rawStatus === "cancelled" ? "cancelled" : rawStatus === "suspended" ? "suspended" : "active";
    const profile: GstinTaxpayerProfile = {
      gstin: res.data.gstin,
      stateCode: res.data.gstin.slice(0, 2),
      pan: res.data.pan,
      entityType: res.data.entityType ?? "Other",
      isCompany: res.data.isCompany,
      legalName: res.live ? res.data.legalName ?? "" : "",
      tradeName: res.live ? res.data.tradeName ?? "" : "",
      status: res.live ? liveStatus : "unverified",
      address: res.data.address ?? {},
    };
    if (res.live) {
      await GstinCache.findOneAndUpdate(
        { tenantId, gstin },
        {
          $set: {
            ...profile,
            status: liveStatus,
            sourceProvider: "gst_api",
            fetchedAt: now,
            expiresAt: new Date(now.getTime() + GSTIN_CACHE_TTL_MS),
          },
        },
        { upsert: true, new: true },
      );
    }
    return { cached: false, live: Boolean(res.live), profile };
  }

  const startedAt = Date.now();
  const profile = await runtime.adapter.lookupGstin(runtime.ctx, gstin);
  const fetchedAt = now;
  const expiresAt = new Date(fetchedAt.getTime() + GSTIN_CACHE_TTL_MS);

  await GstinCache.findOneAndUpdate(
    { tenantId, gstin },
    {
      $set: {
        stateCode: profile.stateCode,
        pan: profile.pan,
        entityType: profile.entityType,
        isCompany: profile.isCompany,
        legalName: profile.legalName,
        tradeName: profile.tradeName,
        status: profile.status,
        address: profile.address,
        sourceProvider: testMode ? "sandbox" : runtime.ctx.provider,
        fetchedAt,
        expiresAt,
      },
    },
    { upsert: true, new: true },
  );

  // Day-scoped idempotency key logs each fresh external lookup cleanly without colliding across 24h refreshes.
  const logKey = `lookup:${gstin}:${fetchedAt.toISOString().slice(0, 13)}:${opts.forceRefresh ? fetchedAt.getTime() : "cached"}`;
  await GspCallLog.updateOne(
    { tenantId, operation: "lookupGstin" satisfies GspOperation, idempotencyKey: logKey },
    {
      $setOnInsert: {
        provider: runtime.ctx.provider,
        status: "success",
        requestSummary: { gstin },
        responseBody: profile as unknown as Record<string, unknown>,
        durationMs: Math.max(0, Date.now() - startedAt),
      },
    },
    { upsert: true },
  );

  return { cached: false, live: !testMode, profile };
}

async function runIdempotentGspCall<TReq extends { docId: string }, TRes extends object>(
  tenantId: string,
  operation: Exclude<GspOperation, "lookupGstin">,
  payload: TReq,
  fn: (adapter: GspAdapter, ctx: GspAdapterContext) => Promise<TRes>,
  overrideAdapter?: GspAdapter,
): Promise<{ replayed: boolean; test: boolean; result: TRes }> {
  const runtime = overrideAdapter
    ? { adapter: overrideAdapter, ctx: { tenantId, provider: overrideAdapter.id, mode: "sandbox" as const } }
    : await resolveDocumentGsp(tenantId);
  const test = runtime.ctx.mode !== "live";
  // A provider's test answers are kept apart from its live ones; another provider's answer is never replayed.
  const idempotencyKey = test && runtime.ctx.provider !== "sandbox" ? `test:${payload.docId}` : payload.docId;
  const existing = await GspCallLog.findOne({ tenantId, operation, idempotencyKey, provider: runtime.ctx.provider }).lean();
  if (existing && existing.status === "success") {
    return { replayed: true, test, result: existing.responseBody as TRes };
  }

  const startedAt = Date.now();
  try {
    const result = await fn(runtime.adapter, runtime.ctx);
    if (operation === "generateIrn" && !(result as { irn?: string }).irn) throw new Error("The GSP returned no IRN.");
    if (operation === "generateEwayBill" && !(result as { ewbNo?: string }).ewbNo) throw new Error("The GSP returned no e-way bill number.");
    await GspCallLog.findOneAndUpdate(
      { tenantId, operation, idempotencyKey },
      {
        $set: {
          provider: runtime.ctx.provider,
          status: "success",
          requestSummary: payload as unknown as Record<string, unknown>,
          responseBody: result as Record<string, unknown>,
          durationMs: Math.max(0, Date.now() - startedAt),
        },
      },
      { upsert: true },
    );
    return { replayed: false, test, result };
  } catch (err: any) {
    await GspCallLog.findOneAndUpdate(
      { tenantId, operation, idempotencyKey },
      {
        $set: {
          provider: runtime.ctx.provider,
          status: "failed",
          requestSummary: payload as unknown as Record<string, unknown>,
          responseBody: {},
          error: err?.message ?? "GSP call failed",
          durationMs: Math.max(0, Date.now() - startedAt),
        },
      },
      { upsert: true },
    );
    throw err;
  }
}

export const generateIrn = (tenantId: string, payload: GenerateIrnPayload, adapter?: GspAdapter) =>
  runIdempotentGspCall<GenerateIrnPayload, GenerateIrnOutput>(
    tenantId,
    "generateIrn",
    payload,
    (a, ctx) => a.generateIrn(ctx, payload),
    adapter,
  );

export const cancelIrn = (tenantId: string, payload: CancelIrnPayload, adapter?: GspAdapter) =>
  runIdempotentGspCall<CancelIrnPayload, CancelIrnOutput>(
    tenantId,
    "cancelIrn",
    payload,
    (a, ctx) => a.cancelIrn(ctx, payload),
    adapter,
  );

export const generateEwayBill = (tenantId: string, payload: GenerateEwayBillPayload, adapter?: GspAdapter) =>
  runIdempotentGspCall<GenerateEwayBillPayload, GenerateEwayBillOutput>(
    tenantId,
    "generateEwayBill",
    payload,
    (a, ctx) => a.generateEwayBill(ctx, payload),
    adapter,
  );

export const cancelEwayBill = (tenantId: string, payload: CancelEwayBillPayload, adapter?: GspAdapter) =>
  runIdempotentGspCall<CancelEwayBillPayload, CancelEwayBillOutput>(
    tenantId,
    "cancelEwayBill",
    payload,
    (a, ctx) => a.cancelEwayBill(ctx, payload),
    adapter,
  );

export type {
  GspAdapter,
  GspAdapterContext,
  GstinTaxpayerProfile,
  GenerateIrnPayload,
  GenerateIrnOutput,
  CancelIrnPayload,
  CancelIrnOutput,
  GenerateEwayBillPayload,
  GenerateEwayBillOutput,
  CancelEwayBillPayload,
  CancelEwayBillOutput,
} from "./types";

