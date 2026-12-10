/** INT-01 (PRD §64.4, §64.12): Connect SDK manifests, the fixture harness (AC-INT-01a) and normalize purity lint (AC-INT-01b). */
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CONNECT_CONNECTORS, getConnectConnector } from "@/lib/connect/connectors";
import { fixtureProblems, loadFixtures } from "@/lib/connect/harness";
import { canonicalEventProblems } from "@/lib/connect/canonical";
import { defaultDedupeKey, manifestProblems, type Connector } from "@/lib/connect/sdk";
import { listConnectors } from "@/lib/integrations/registry";

describe("Connect SDK connectors", () => {
  it.each(CONNECT_CONNECTORS.map((c) => [c.manifest.id, c] as const))("%s: valid manifest, fixtures present and normalize matches them", (_id, c) => {
    expect(fixtureProblems(c, loadFixtures(c.manifest.id))).toEqual([]);
  });

  it("covers every catalogue connector that accepts webhooks, with the same signature spec", () => {
    for (const old of listConnectors().filter((x) => x.webhook)) {
      const c = getConnectConnector(old.id);
      expect(c, old.id).not.toBeNull();
      const w = c!.manifest.ingress.webhook!;
      expect([w.header, w.scheme, w.secretField]).toEqual([old.webhook!.header, old.webhook!.scheme, old.webhook!.secretField]);
    }
  });

  it("AC-INT-01a: a connector without normalize fixtures fails", () => {
    const razorpay = getConnectConnector("razorpay")!;
    const ghost: Connector = { ...razorpay, manifest: { ...razorpay.manifest, id: "ghost" } };
    expect(fixtureProblems(ghost, loadFixtures("ghost")).join(" ")).toMatch(/no normalize fixtures.*AC-INT-01a/);
    expect(fixtureProblems(ghost, []).join(" ")).toMatch(/normalize\.ts/);
  });

  it("validates manifests", () => {
    const m = getConnectConnector("razorpay")!.manifest;
    expect(manifestProblems(m)).toEqual([]);
    const bad = { ...m, id: "Bad Id", version: "1", ingress: { webhook: { ...m.ingress.webhook!, secretField: "keyId", keepHeaders: ["x-razorpay-signature"] } }, rateLimit: { perSecond: 0, burst: 0 } };
    expect(manifestProblems(bad)).toEqual(expect.arrayContaining([
      expect.stringMatching(/^id/), expect.stringMatching(/semver/), expect.stringMatching(/secretField keyId/), expect.stringMatching(/keepHeaders/), expect.stringMatching(/rateLimit/),
    ]));
    expect(manifestProblems({ ...m, ingress: {}, capabilities: ["payments.read"] })).toEqual([expect.stringMatching(/needs an ingress/)]);
  });

  it("dedupe key is the provider event id, else a stable hash of type, object id and state", () => {
    const e = { eventId: null, type: "payment.captured", objectType: "payment", objectId: "pay_1", occurredAt: null, object: { status: "captured" } };
    expect(defaultDedupeKey({ ...e, eventId: "evt_1" })).toBe("evt:evt_1");
    expect(defaultDedupeKey(e)).toBe(defaultDedupeKey({ ...e }));
    expect(defaultDedupeKey(e)).not.toBe(defaultDedupeKey({ ...e, object: { status: "refunded" } }));
  });

  it("rejects canonical events with float money or a missing currency", () => {
    const ok = { type: "payment.captured", tenantId: "t", entityId: "t", connectionId: "c", source: { provider: "p", objectType: "o", objectId: "1", eventId: null }, occurredAt: "2026-12-10T00:00:00Z", amountMinor: 100, currency: "INR", fields: {} } as const;
    expect(canonicalEventProblems(ok)).toEqual([]);
    expect(canonicalEventProblems({ ...ok, amountMinor: 1.5 }).join()).toMatch(/integer/);
    expect(canonicalEventProblems({ ...ok, currency: null }).join()).toMatch(/currency/);
  });
});

describe("AC-INT-01b: normalize is pure (lint)", () => {
  const probe = async (code: string) => {
    const { ESLint } = await import("eslint");
    const eslint = new ESLint({ overrideConfigFile: path.join(process.cwd(), "eslint.config.mjs") });
    const [r] = await eslint.lintText(code, { filePath: path.join(process.cwd(), "lib", "connect", "connectors", "razorpay", "normalize.ts") });
    return (r?.messages ?? []).map((m) => m.message).join(" | ");
  };
  it.each([
    ['import Account from "@/models/finance/Account";\nexport const x = Account;\n'],
    ['import connectDB from "@/lib/db";\nexport const x = connectDB;\n'],
    ['import mongoose from "mongoose";\nexport const x = mongoose;\n'],
    ['import { createPostedJournalEntry } from "@/lib/accounting/posting";\nexport const x = createPostedJournalEntry;\n'],
    ["export const x = () => fetch(\"https://api.razorpay.com\");\n"],
  ])("fails for %s", async (code) => {
    expect(await probe(code)).toMatch(/AC-INT-01b/);
  }, 60_000);
  it("passes a pure normalize", async () => {
    expect(await probe('import type { NormCtx } from "@/lib/connect/sdk";\nexport const x = (c: NormCtx) => c.tenantId;\n')).not.toMatch(/AC-INT-01b/);
  }, 60_000);
});
