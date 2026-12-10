/** INT-02 body store: the Azure Blob adapter (REST, SAS URL) encrypts, never overwrites and stays inside its tenant. No network: fetch is mocked. */
import crypto from "node:crypto";
import { describe, expect, it, vi } from "vitest";

process.env.ENCRYPTION_KEY ??= crypto.randomBytes(32).toString("base64");

import { azureBlobStore } from "@/lib/connect/bodyStore";
import { updatedRoots } from "@/models/shared/RawEvent";

const SAS = "https://acct.blob.core.windows.net/raw-events?sv=2023-11-03&sig=abc";
const key = { tenantId: "t1", connectionId: "c1", digest: "d1" };

describe("azureBlobStore", () => {
  it("PUTs the encrypted body once (If-None-Match *), treats 409 as already stored and reads it back", async () => {
    const blobs = new Map<string, string>();
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      expect(u.searchParams.get("sig")).toBe("abc");
      if (init?.method === "PUT") {
        expect(init.headers).toMatchObject({ "x-ms-blob-type": "BlockBlob", "If-None-Match": "*" });
        if (blobs.has(u.pathname)) return new Response(null, { status: 409 });
        blobs.set(u.pathname, String(init.body));
        return new Response(null, { status: 201 });
      }
      return new Response(blobs.get(u.pathname) ?? "", { status: blobs.has(u.pathname) ? 200 : 404 });
    });
    const store = azureBlobStore(SAS, fetchMock as unknown as typeof fetch);
    const ref = await store.put(key, '{"amount":100}');
    expect(ref).toBe("blob:t1/c1/d1.enc");
    expect([...blobs.keys()]).toEqual(["/raw-events/t1/c1/d1.enc"]);
    expect([...blobs.values()][0]).not.toContain("amount");
    expect(await store.put(key, '{"amount":100}')).toBe(ref);
    expect(await store.get("t1", ref)).toBe('{"amount":100}');
    await expect(store.get("t2", ref)).rejects.toThrow(/another workspace/);
  });

  it("fails loudly on any other status, and refuses unsafe key parts", async () => {
    const store = azureBlobStore(SAS, (async () => new Response(null, { status: 503 })) as unknown as typeof fetch);
    await expect(store.put(key, "x")).rejects.toThrow(/503/);
    await expect(store.put({ ...key, tenantId: "../x" }, "x")).rejects.toThrow(/Unsafe/);
  });
});

describe("raw_events immutability helper", () => {
  it("names the field roots an update touches", () => {
    expect(updatedRoots({ $set: { status: "posted", "canonicalIds.0": "x" }, $inc: { attempts: 1 } })).toEqual(["status", "canonicalIds", "attempts"]);
    expect(updatedRoots({ bodyRef: "x" })).toEqual(["bodyRef"]);
    expect(updatedRoots({ $set: { status: "x" }, $setOnInsert: { createdAt: new Date() } })).toEqual(["status"]);
    expect(updatedRoots([{ $set: { status: "x" } }])).toEqual(["<pipeline>"]);
  });
});
