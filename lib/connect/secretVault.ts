/**
 * Secret vault (INT-05, §64.9 "credentials move from the Mongo field to Azure Key Vault", D19). Connections store
 * only secret names (`credentialRef`). With AZURE_KEY_VAULT_URL + AZURE_TENANT_ID + AZURE_CLIENT_ID +
 * AZURE_CLIENT_SECRET set, secrets live in Azure Key Vault (REST, client-credentials token); otherwise in the
 * encrypted `connect_vault_secrets` collection. Every call is scoped by tenant. Server only.
 */
import { encrypt, decrypt } from "@/lib/crypto";
import ConnectVaultSecret from "@/models/shared/ConnectVaultSecret";

export interface SecretVault {
  kind: "azure_key_vault" | "mongo";
  set(tenantId: string, name: string, value: string): Promise<void>;
  get(tenantId: string, name: string): Promise<string | null>;
  remove(tenantId: string, name: string): Promise<void>;
}

/** Key Vault names: 1-127 of [0-9a-zA-Z-]. */
export function secretName(connectionId: string, fieldKey: string): string {
  const name = `conn-${connectionId}-${fieldKey}`.replace(/[^0-9a-zA-Z-]/g, "-");
  if (name.length > 127) throw new Error("Secret name too long");
  return name;
}
const assertName = (name: string) => {
  if (!/^[0-9a-zA-Z-]{1,127}$/.test(name)) throw new Error("Invalid secret name");
};

export const mongoVault: SecretVault = {
  kind: "mongo",
  async set(tenantId, name, value) {
    assertName(name);
    await ConnectVaultSecret.findOneAndUpdate({ tenantId, name }, { $set: { cipher: encrypt(value) } }, { upsert: true });
  },
  async get(tenantId, name) {
    const doc = await ConnectVaultSecret.findOne({ tenantId, name }).lean();
    return doc ? decrypt(doc.cipher) : null;
  },
  async remove(tenantId, name) {
    await ConnectVaultSecret.deleteOne({ tenantId, name });
  },
};

type AzureEnv = { vaultUrl: string; tenantId: string; clientId: string; clientSecret: string };

export function azureKeyVault(env: AzureEnv, fetchImpl: typeof fetch = fetch): SecretVault {
  const API = "api-version=7.4";
  let token: { value: string; until: number } | null = null;
  const bearer = async () => {
    if (token && token.until > Date.now() + 60_000) return token.value;
    const res = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(env.tenantId)}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.clientId, client_secret: env.clientSecret, scope: "https://vault.azure.net/.default" }).toString(),
    });
    if (!res.ok) throw new Error(`Key Vault token request failed (${res.status})`);
    const j = (await res.json()) as { access_token: string; expires_in: number };
    token = { value: j.access_token, until: Date.now() + j.expires_in * 1000 };
    return token.value;
  };
  const url = (name: string) => `${env.vaultUrl.replace(/\/$/, "")}/secrets/${name}?${API}`;
  return {
    kind: "azure_key_vault",
    async set(tenantId, name, value) {
      assertName(name);
      const res = await fetchImpl(url(name), {
        method: "PUT",
        headers: { Authorization: `Bearer ${await bearer()}`, "Content-Type": "application/json" },
        body: JSON.stringify({ value, tags: { tenantId } }),
      });
      if (!res.ok) throw new Error(`Key Vault write failed (${res.status})`);
    },
    async get(tenantId, name) {
      assertName(name);
      const res = await fetchImpl(url(name), { headers: { Authorization: `Bearer ${await bearer()}` } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Key Vault read failed (${res.status})`);
      const j = (await res.json()) as { value: string; tags?: Record<string, string> };
      if (j.tags?.tenantId !== tenantId) throw new Error("Secret belongs to another workspace");
      return j.value;
    },
    async remove(tenantId, name) {
      assertName(name);
      // Soft delete (the vault's recovery window keeps it); a missing secret is already gone.
      const res = await fetchImpl(`${env.vaultUrl.replace(/\/$/, "")}/secrets/${name}?${API}`, { method: "DELETE", headers: { Authorization: `Bearer ${await bearer()}` } });
      if (!res.ok && res.status !== 404) throw new Error(`Key Vault delete failed (${res.status})`);
    },
  };
}

export function secretVault(): SecretVault {
  const e = process.env;
  return e.AZURE_KEY_VAULT_URL && e.AZURE_TENANT_ID && e.AZURE_CLIENT_ID && e.AZURE_CLIENT_SECRET
    ? azureKeyVault({ vaultUrl: e.AZURE_KEY_VAULT_URL, tenantId: e.AZURE_TENANT_ID, clientId: e.AZURE_CLIENT_ID, clientSecret: e.AZURE_CLIENT_SECRET })
    : mongoVault;
}
