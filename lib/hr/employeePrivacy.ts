import crypto from "node:crypto";
import type { ClientSession } from "mongoose";
import { decrypt, encryptVersioned } from "@/lib/crypto";
import { encryptPan, maskPan, normalizePan, upsertPartyWithRole } from "@/lib/masters/partyService";

/**
 * HR-01 (Cross-module 09 pp. 2, 9): Employee privacy helpers — encrypted PAN/UAN/ESIC,
 * tokenized bank references (no plaintext account number stored in bank.accountTokenRef),
 * agent masking, and Party master linking (`role: "employee"`).
 */

function sealSensitiveString(value: string): string {
  const clean = value.trim();
  if (!clean) return "";
  if (process.env.ENCRYPTION_KEY) {
    return encryptVersioned(clean);
  }
  return encryptPan(clean);
}

export function revealSensitiveString(payload?: string | null): string | undefined {
  if (!payload) return undefined;
  if (process.env.ENCRYPTION_KEY) {
    return decrypt(payload);
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("ENCRYPTION_KEY is required in production to decrypt employee identifiers.");
  }
  const devKey = crypto.createHash("sha256").update(process.env.AUTH_SECRET || "aupulens-dev-pan-key").digest();
  const raw = payload.startsWith("enc:v1:") ? payload.slice("enc:v1:".length).split(":").slice(1).join(":") : payload;
  const [ivB64, authTagB64, ctB64] = raw.split(":");
  if (!ivB64 || !authTagB64 || !ctB64) return undefined;
  const decipher = crypto.createDecipheriv("aes-256-gcm", devKey, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(authTagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
}

function last4(val: string): string {
  const clean = val.trim();
  return clean.length <= 4 ? clean : clean.slice(-4);
}

export function hashEmployeeBankAccount(tenantId: string, accountNumber: string, ifsc?: string): string {
  const cleanAcc = accountNumber.replace(/\s+/g, "").toUpperCase();
  const cleanIfsc = (ifsc || "").replace(/\s+/g, "").toUpperCase();
  return crypto.createHash("sha256").update(`${tenantId}:bank:${cleanIfsc}:${cleanAcc}`).digest("hex");
}

export function encryptEmployeeIds(input: {
  pan?: string | null;
  uan?: string | null;
  esicIp?: string | null;
  aadhaarLast4?: string | null;
}) {
  const out: {
    panEnc?: string;
    uanEnc?: string;
    esicIpEnc?: string;
    aadhaarLast4Enc?: string;
    panLast4?: string;
    uanLast4?: string;
    esicLast4?: string;
  } = {};

  const normPan = normalizePan(input.pan);
  if (normPan) {
    out.panEnc = sealSensitiveString(normPan);
    out.panLast4 = normPan.slice(-4);
  }
  if (input.uan?.trim()) {
    const cleanUan = input.uan.trim();
    out.uanEnc = sealSensitiveString(cleanUan);
    out.uanLast4 = last4(cleanUan);
  }
  if (input.esicIp?.trim()) {
    const cleanEsic = input.esicIp.trim();
    out.esicIpEnc = sealSensitiveString(cleanEsic);
    out.esicLast4 = last4(cleanEsic);
  }
  if (input.aadhaarLast4?.trim()) {
    const cleanA4 = input.aadhaarLast4.trim().slice(-4);
    out.aadhaarLast4Enc = sealSensitiveString(cleanA4);
  }
  return out;
}

export function tokenizeEmployeeBank(
  tenantId: string,
  accountNumber: string,
  ifsc?: string,
): { accountTokenRef: string; ifsc: string; maskedAccount: string; accountHash: string; accountEnc: string } {
  const cleanAcc = accountNumber.replace(/\s+/g, "");
  const cleanIfsc = (ifsc || "").trim().toUpperCase();
  const accountHash = hashEmployeeBankAccount(tenantId, cleanAcc, cleanIfsc);
  const maskedAccount = `${"*".repeat(Math.max(4, cleanAcc.length - 4))}${cleanAcc.slice(-4)}`;
  // Token reference points at vault handle while accountEnc keeps AES-256-GCM ciphertext for authorized NEFT export
  const accountTokenRef = `vault://hr/bank/${accountHash.slice(0, 24)}`;
  const accountEnc = sealSensitiveString(cleanAcc);
  return { accountTokenRef, ifsc: cleanIfsc, maskedAccount, accountHash, accountEnc };
}

/** Strips encrypted/raw PII and salary figures when reading employees from AI agent tools. */
export function maskEmployeeForAgent(emp: Record<string, any>): Record<string, unknown> {
  return {
    _id: String(emp._id),
    employeeCode: emp.employeeCode,
    firstName: emp.firstName,
    lastName: emp.lastName,
    email: emp.email,
    departmentId: emp.departmentId ? String(emp.departmentId) : undefined,
    orgUnitId: emp.orgUnitId ? String(emp.orgUnitId) : undefined,
    workStateCode: emp.workStateCode ?? emp.address?.state,
    lifecycleStatus: emp.lifecycleStatus,
    dateOfJoining: emp.dateOfJoining,
    lastWorkingDate: emp.exitDetails?.lastWorkingDate,
    idsMasked: {
      pan: emp.ids?.panLast4 ? maskPan(`XXXXX${emp.ids.panLast4}X`) ?? `******${emp.ids.panLast4}` : undefined,
      uanLast4: emp.ids?.uanLast4,
      esicLast4: emp.ids?.esicLast4,
    },
    bankMasked: emp.bank?.maskedAccount
      ? { maskedAccount: emp.bank.maskedAccount, ifsc: emp.bank.ifsc, tokenPresent: Boolean(emp.bank.accountTokenRef) }
      : undefined,
  };
}

export async function ensureEmployeeParty(input: {
  tenantId: string;
  legalName: string;
  email?: string;
  phone?: string;
  pan?: string | null;
  legacyId?: string;
  actorUserId?: string;
  session?: ClientSession | null;
}): Promise<string> {
  const { party } = await upsertPartyWithRole({
    tenantId: input.tenantId,
    legalName: input.legalName,
    email: input.email,
    phone: input.phone,
    pan: input.pan ?? undefined,
    role: "employee",
    source: input.legacyId ? { module: "hr", legacyId: input.legacyId } : { module: "hr" },
    actorUserId: input.actorUserId,
    enrichFromGsp: false,
    createProposalOnFuzzy: false,
  });
  return String(party._id);
}

