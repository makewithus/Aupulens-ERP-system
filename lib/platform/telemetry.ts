/**
 * QA-06 (FTG pp. 6-7, D43): lightweight Azure Application Insights emitter, no SDK dependency.
 * Sends envelopes to `<IngestionEndpoint>/v2/track` when APPLICATIONINSIGHTS_CONNECTION_STRING is set;
 * otherwise logs one line (or nothing in tests). Never throws and never blocks the caller on the network.
 */

type Props = Record<string, string | number | boolean | null | undefined>;

export function parseConnectionString(raw: string | undefined): { iKey: string; endpoint: string } | null {
  if (!raw) return null;
  const parts = Object.fromEntries(
    raw.split(";").map((p) => p.trim()).filter(Boolean).map((p) => {
      const i = p.indexOf("=");
      return [p.slice(0, i).toLowerCase(), p.slice(i + 1)];
    }),
  );
  const iKey = parts.instrumentationkey;
  if (!iKey) return null;
  const endpoint = (parts.ingestionendpoint || "https://dc.services.visualstudio.com").replace(/\/+$/, "");
  return { iKey, endpoint };
}

const strProps = (p: Props = {}) =>
  Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]));

export function buildEnvelope(iKey: string, kind: "Event" | "Metric" | "Exception", baseData: Record<string, unknown>, time = new Date()) {
  return {
    name: `Microsoft.ApplicationInsights.${iKey.replace(/-/g, "")}.${kind}`,
    time: time.toISOString(),
    iKey,
    tags: { "ai.cloud.role": "aupulens-erp" },
    data: { baseType: `${kind}Data`, baseData: { ver: 2, ...baseData } },
  };
}

async function send(kind: "Event" | "Metric" | "Exception", baseData: Record<string, unknown>): Promise<void> {
  try {
    const cfg = parseConnectionString(process.env.APPLICATIONINSIGHTS_CONNECTION_STRING);
    if (!cfg) {
      if (process.env.NODE_ENV !== "test") console.info(`[telemetry] ${kind}`, JSON.stringify(baseData));
      return;
    }
    await fetch(`${cfg.endpoint}/v2/track`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify([buildEnvelope(cfg.iKey, kind, baseData)]),
      signal: AbortSignal.timeout(5_000),
    });
  } catch (err) {
    console.warn("[telemetry] send failed", err instanceof Error ? err.message : String(err));
  }
}

export function trackEvent(name: string, properties?: Props, measurements?: Record<string, number>): Promise<void> {
  return send("Event", { name, properties: strProps(properties), measurements });
}

export function trackMetric(name: string, value: number, properties?: Props): Promise<void> {
  return send("Metric", { metrics: [{ name, value, count: 1 }], properties: strProps(properties) });
}

export function trackException(err: unknown, properties?: Props): Promise<void> {
  const e = err instanceof Error ? err : new Error(String(err));
  return send("Exception", {
    exceptions: [{ typeName: e.name, message: e.message, hasFullStack: Boolean(e.stack), stack: e.stack }],
    severityLevel: 3,
    properties: strProps(properties),
  });
}
