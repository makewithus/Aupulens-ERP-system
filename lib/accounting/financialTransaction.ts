/**
 * C-21 (D-14): runs a bill/invoice posting or payment as one MongoDB transaction.
 *
 * - `session.withTransaction` reruns the callback on TransientTransactionError (e.g. a write conflict with a
 *   concurrent payment on the same document) and retries the commit on UnknownTransactionCommitResult. The
 *   callback must therefore reload what it writes and start from fresh state on every attempt.
 * - Side effects queued in `tx.afterCommit` (the `journal.posted` event) run once, after a successful commit.
 *   Each attempt starts with an empty queue, so aborted attempts never emit.
 * - Without transaction support: production refuses (503) instead of writing non-atomically; any other
 *   NODE_ENV (local standalone mongod) keeps the previous non-atomic behaviour.
 */
import mongoose from "mongoose";
import type { PostingTx } from "@/lib/accounting/posting";

export class FinancialTransactionError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

// ReplicaSetNoPrimary still supports transactions; the operation then fails on server selection, never silently.
const TRANSACTION_TOPOLOGIES = new Set(["ReplicaSetWithPrimary", "ReplicaSetNoPrimary", "Sharded", "LoadBalanced"]);

export function supportsTransactions(): boolean {
  try {
    const type = (mongoose.connection.getClient() as any)?.topology?.description?.type;
    return TRANSACTION_TOPOLOGIES.has(type);
  } catch {
    return false;
  }
}

export async function runFinancialTransaction<T>(fn: (tx: PostingTx | null) => Promise<T>): Promise<T> {
  if (!supportsTransactions()) {
    if (process.env.NODE_ENV === "production") {
      throw new FinancialTransactionError("Posting is unavailable: the database does not support transactions.", 503);
    }
    // shortcut: standalone dev/test mongod has no transactions; old non-atomic path, proves nothing about production atomicity.
    return fn(null);
  }

  const session = await mongoose.startSession();
  try {
    let result: T;
    let afterCommit: PostingTx["afterCommit"] = [];
    await session.withTransaction(async () => {
      afterCommit = [];
      result = await fn({ session, afterCommit });
    });
    for (const effect of afterCommit) await effect();
    return result!;
  } finally {
    await session.endSession();
  }
}

/**
 * Reloads a document inside the transaction and refuses (409) if it changed since the caller validated it.
 * A concurrent payment that committed first changes `updatedAt`, so the second request stops here, also on retry.
 */
export async function reloadUnchanged<D extends { updatedAt?: Date }>(
  model: mongoose.Model<any>,
  filter: Record<string, unknown>,
  validated: D,
  tx: PostingTx,
) {
  const fresh = await model.findOne(filter).session(tx.session);
  if (!fresh || +new Date(fresh.updatedAt) !== +new Date(validated.updatedAt as Date)) {
    throw new FinancialTransactionError("This document was changed by another request. Reload it and try again.", 409);
  }
  return fresh;
}
