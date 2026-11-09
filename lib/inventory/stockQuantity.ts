import mongoose from "mongoose";

/**
 * How a `Stock` ledger row changes on-hand quantity (C-07). Writers disagree on sign: stock moves store outgoing rows as
 * negative `out`, while transfers and manufacturing store positive `out`; manual counts store a signed `adjustment`. So the
 * direction comes from `type` for in/out, and adjustments keep their sign. Reservation rows (`isReserved`) are not stock.
 * Every on-hand reader uses this, so historical rows of either convention are read correctly without a data migration.
 */
export function effectiveQuantity(row: { type?: string; quantity?: number; isReserved?: boolean }): number {
  if (row.isReserved) return 0;
  const q = Number(row.quantity) || 0;
  if (row.type === "out") return -Math.abs(q);
  if (row.type === "in") return Math.abs(q);
  return q;
}

/** Aggregation form of `effectiveQuantity`: use as `{ $sum: EFFECTIVE_QUANTITY }` after matching `NOT_RESERVED`. */
export const EFFECTIVE_QUANTITY = {
  $switch: {
    branches: [
      { case: { $eq: ["$type", "out"] }, then: { $multiply: [-1, { $abs: { $ifNull: ["$quantity", 0] } }] } },
      { case: { $eq: ["$type", "in"] }, then: { $abs: { $ifNull: ["$quantity", 0] } } },
    ],
    default: { $ifNull: ["$quantity", 0] },
  },
};

/** Reservation rows hold stock for a pending delivery; they are not physical stock. */
export const NOT_RESERVED = { isReserved: { $ne: true } };

/** Aggregation pipelines are not cast by Mongoose: product ids must be ObjectIds to match `Stock.product`. */
export function productObjectIds(ids: unknown[]): mongoose.Types.ObjectId[] {
  return ids.map(String).filter((id) => mongoose.isValidObjectId(id)).map((id) => new mongoose.Types.ObjectId(id));
}
