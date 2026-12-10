import mongoose, { Model, Schema } from "mongoose";

/**
 * INT-05 / D19: the secret vault's fallback when Azure Key Vault is not configured. Holds only AES-256-GCM
 * ciphertext (lib/crypto, key outside Mongo), keyed by the secret name a connection stores in `credentialRef`.
 * Connections themselves never hold a secret value or its ciphertext (AC-INT-05a).
 */
export interface IConnectVaultSecret {
  name: string;
  tenantId: string;
  cipher: string;
}

const ConnectVaultSecretSchema = new Schema<IConnectVaultSecret>(
  {
    name: { type: String, required: true },
    tenantId: { type: String, required: true },
    cipher: { type: String, required: true },
  },
  { timestamps: true, collection: "connect_vault_secrets" },
);
ConnectVaultSecretSchema.index({ tenantId: 1, name: 1 }, { unique: true });

const ConnectVaultSecret: Model<IConnectVaultSecret> =
  (mongoose.models.ConnectVaultSecret as Model<IConnectVaultSecret>) || mongoose.model<IConnectVaultSecret>("ConnectVaultSecret", ConnectVaultSecretSchema);
export default ConnectVaultSecret;
