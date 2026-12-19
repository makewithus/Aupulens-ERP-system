import crypto from "crypto";

// AES-256-GCM at-rest encryption for reversible secrets (e.g. GSP/NIC portal
// credentials) that cannot use one-way bcrypt hashing like user passwords do.
const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;

function decodeKey(secret: string): Buffer {
  const key = secret.length === 64 ? Buffer.from(secret, "hex") : Buffer.from(secret, "base64");
  if (key.length !== 32) {
    throw new Error("ENCRYPTION_KEY must decode to exactly 32 bytes (base64 or hex)");
  }
  return key;
}

function getKey(): Buffer {
  const secret = process.env.ENCRYPTION_KEY;
  if (!secret) {
    throw new Error("Please define the ENCRYPTION_KEY environment variable (32-byte, base64 or hex encoded)");
  }
  return decodeKey(secret);
}

function getPreviousKeys(): Array<{ id: string; key: Buffer }> {
  const out: Array<{ id: string; key: Buffer }> = [];
  const prev = process.env.ENCRYPTION_KEY_PREVIOUS;
  if (prev) {
    for (const part of prev.split(",").map((s) => s.trim()).filter(Boolean)) {
      // "id=secret" only when the prefix is a short id and a secret follows; base64 "=" padding
      // (raw key, no id) must never be read as a separator, and the secret keeps its own padding.
      const eq = part.indexOf("=");
      const id = eq > 0 ? part.slice(0, eq) : "";
      const rest = eq > 0 ? part.slice(eq + 1) : "";
      const idForm = /^[A-Za-z0-9_-]{1,32}$/.test(id) && rest.replace(/=+$/, "").length > 0;
      out.push(idForm ? { id, key: decodeKey(rest) } : { id: "prev", key: decodeKey(part) });
    }
  }
  return out;
}

export function activeKeyVersion(): string {
  return process.env.ENCRYPTION_KEY_VERSION?.trim() || "k1";
}

function decryptWithKey(ivB64: string, authTagB64: string, ciphertextB64: string, key: Buffer): string {
  const iv = Buffer.from(ivB64, "base64");
  const authTag = Buffer.from(authTagB64, "base64");
  const ciphertext = Buffer.from(ciphertextB64, "base64");
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return plaintext.toString("utf8");
}

// Returns "iv:authTag:ciphertext", all base64, colon-joined for storage in a single string field.
export function encrypt(plainText: string): string {
  const key = getKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv.toString("base64"), authTag.toString("base64"), ciphertext.toString("base64")].join(":");
}

/** Versioned envelope (`enc:v1:<keyId>:<iv>:<tag>:<ct>`) for key-rotation tracking (CMP-07). */
export function encryptVersioned(plainText: string): string {
  return `enc:v1:${activeKeyVersion()}:${encrypt(plainText)}`;
}

export function needsEncryptionRotation(payload: string): boolean {
  if (!payload) return false;
  if (!payload.startsWith("enc:v1:")) return true;
  const keyId = payload.slice("enc:v1:".length).split(":")[0];
  return keyId !== activeKeyVersion();
}

export function decrypt(payload: string): string {
  const raw = payload.startsWith("enc:v1:")
    ? payload.slice("enc:v1:".length).split(":").slice(1).join(":")
    : payload;
  const [ivB64, authTagB64, ciphertextB64] = raw.split(":");
  if (!ivB64 || !authTagB64 || !ciphertextB64) {
    throw new Error("Invalid encrypted payload format");
  }
  const primary = getKey();
  try {
    return decryptWithKey(ivB64, authTagB64, ciphertextB64, primary);
  } catch (primaryErr) {
    for (const candidate of getPreviousKeys()) {
      try {
        return decryptWithKey(ivB64, authTagB64, ciphertextB64, candidate.key);
      } catch {
        // try next key in rotation keyring
      }
    }
    throw primaryErr;
  }
}

export function rotateEncrypted(payload: string): string {
  return encryptVersioned(decrypt(payload));
}

/** Binary form of `encrypt` (EXP-01 export payloads): iv (12) | authTag (16) | ciphertext, same key. */
export function encryptBuffer(plain: Buffer): Buffer {
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, getKey(), iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptBuffer(payload: Buffer): Buffer {
  const decipher = crypto.createDecipheriv(ALGORITHM, getKey(), payload.subarray(0, IV_LENGTH));
  decipher.setAuthTag(payload.subarray(IV_LENGTH, IV_LENGTH + 16));
  return Buffer.concat([decipher.update(payload.subarray(IV_LENGTH + 16)), decipher.final()]);
}
