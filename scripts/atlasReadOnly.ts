/**
 * QA-04 (2026-11-15): connection guard for the scripts/verify-atlas-*.ts verification scripts.
 *
 * - Requires a dedicated read-only credential in ATLAS_READONLY_URI. Never falls back to MONGODB_URI (the
 *   application's read-write credential) and refuses when both are the same string.
 * - After connecting, asks the server for the user's privileges and disconnects + exits if any write action is
 *   granted, so a read-write user put into ATLAS_READONLY_URI by mistake is refused before any query runs.
 * - Never prints the URI or any part of the credential.
 */
import mongoose from "mongoose";

const WRITE_ACTIONS = new Set([
  "insert", "update", "remove", "createCollection", "createIndex", "dropCollection", "dropDatabase",
  "dropIndex", "renameCollectionSameDB", "bypassDocumentValidation", "convertToCapped", "collMod",
]);

/** Returns the read-only URI or an error message (pure; tested in tests/scripts/atlasReadOnly.test.ts). */
export function pickReadOnlyUri(env: NodeJS.ProcessEnv): { uri: string } | { error: string } {
  const uri = env.ATLAS_READONLY_URI?.trim();
  if (!uri) return { error: "ATLAS_READONLY_URI is not set. These scripts need a dedicated read-only Atlas user; MONGODB_URI is never used." };
  if (env.MONGODB_URI && uri === env.MONGODB_URI.trim()) return { error: "ATLAS_READONLY_URI equals MONGODB_URI (the application's read-write credential). Refusing." };
  return { uri };
}

/** Write actions found in a connectionStatus privileges list (pure). */
export function writeActionsIn(privileges: { actions?: string[] }[] = []): string[] {
  return [...new Set(privileges.flatMap((p) => p.actions ?? []).filter((a) => WRITE_ACTIONS.has(a)))].sort();
}

export async function connectAtlasReadOnly(): Promise<void> {
  const picked = pickReadOnlyUri(process.env);
  if ("error" in picked) {
    console.error(picked.error);
    process.exit(1);
  }
  await mongoose.connect(picked.uri);
  const status: any = await mongoose.connection.db!.admin().command({ connectionStatus: 1, showPrivileges: true });
  const users = status?.authInfo?.authenticatedUsers ?? [];
  const writes = writeActionsIn(status?.authInfo?.authenticatedUserPrivileges);
  if (!users.length || writes.length) {
    await mongoose.disconnect();
    console.error(users.length ? `Refusing: the ATLAS_READONLY_URI user has write privileges (${writes.join(", ")}).` : "Refusing: could not confirm an authenticated read-only user.");
    process.exit(1);
  }
}
