/** INT-05 Azure Key Vault adapter (REST, client credentials) with a mocked fetch: no network, no real vault. */
import { describe, expect, it, vi } from "vitest";
import { azureKeyVault, secretName } from "@/lib/connect/secretVault";

const env = { vaultUrl: "https://aupulens-in.vault.azure.net/", tenantId: "aad-tenant", clientId: "cid", clientSecret: "csecret" };

describe("azureKeyVault", () => {
  it("gets one token, stores with the tenant tag, refuses another tenant's secret, and treats 404 as missing", async () => {
    const secrets = new Map<string, { value: string; tags: Record<string, string> }>();
    let tokens = 0;
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(url));
      if (u.hostname === "login.microsoftonline.com") {
        tokens += 1;
        expect(String(init?.body)).toContain("scope=https%3A%2F%2Fvault.azure.net%2F.default");
        return Response.json({ access_token: "tok", expires_in: 3600 });
      }
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer tok");
      expect(u.searchParams.get("api-version")).toBe("7.4");
      const name = u.pathname.replace("/secrets/", "");
      if (init?.method === "PUT") {
        secrets.set(name, JSON.parse(String(init.body)));
        return Response.json({ id: name });
      }
      if (init?.method === "DELETE") return new Response(null, { status: secrets.delete(name) ? 200 : 404 });
      const s = secrets.get(name);
      return s ? Response.json(s) : new Response(null, { status: 404 });
    });
    const vault = azureKeyVault(env, fetchMock as unknown as typeof fetch);
    const name = secretName("6740aa", "webhookSecret");
    await vault.set("t1", name, "whsec_x");
    expect(secrets.get(name)).toEqual({ value: "whsec_x", tags: { tenantId: "t1" } });
    expect(await vault.get("t1", name)).toBe("whsec_x");
    await expect(vault.get("t2", name)).rejects.toThrow(/another workspace/);
    await vault.remove("t1", name);
    expect(await vault.get("t1", name)).toBeNull();
    await vault.remove("t1", name);
    expect(tokens).toBe(1);
    await expect(vault.set("t1", "bad name!", "x")).rejects.toThrow(/Invalid secret name/);
  });

  it("fails loudly when the vault refuses a write", async () => {
    const vault = azureKeyVault(env, (async (url: string) => (String(url).includes("login") ? Response.json({ access_token: "t", expires_in: 3600 }) : new Response(null, { status: 403 }))) as unknown as typeof fetch);
    await expect(vault.set("t1", "conn-a-b", "x")).rejects.toThrow(/403/);
  });
});
