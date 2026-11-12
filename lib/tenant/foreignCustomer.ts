import mongoose from "mongoose";
import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import Customer from "@/models/sales/Customer";

const DEFAULT_ALIASES = ["default", "default-tenant"];

/** The tenant ids a workspace's own records may carry: the reserved aliases are one workspace. */
export const ownTenantIds = (tenantId: string) => (DEFAULT_ALIASES.includes(tenantId) ? DEFAULT_ALIASES : [tenantId]);

/**
 * True only when the id is a customer or vendor that positively belongs to another workspace. Screens then populate
 * that reference and AI workflows read it, so saving one would expose the other workspace's record. An unknown id is not
 * foreign: each route keeps its existing handling of it, and legacy records are unaffected.
 */
export async function isForeignRecord(model: { exists: (filter: any) => any }, reference: unknown, tenantId: string): Promise<boolean> {
  const id = (reference as { _id?: unknown } | null)?._id ?? reference; // screens send populated references back
  if (!id || !mongoose.isValidObjectId(id)) return false;
  await connectDB();
  return Boolean(await model.exists({ _id: id, tenantId: { $nin: ownTenantIds(tenantId) } }));
}

export const isForeignCustomer = (id: unknown, tenantId: string) => isForeignRecord(Customer, id, tenantId);

/** For routes: [model, ids] pairs to check. Returns the response to send when any id is foreign, otherwise null. */
export async function rejectForeignRecords(refs: [{ exists: (filter: any) => any }, unknown[]][], tenantId: string): Promise<NextResponse | null> {
  for (const [model, ids] of refs) {
    for (const id of ids) {
      if (await isForeignRecord(model, id, tenantId)) return NextResponse.json({ error: "A linked record was not found.", message: "A linked record was not found." }, { status: 400 });
    }
  }
  return null;
}

/** For routes: the response to return when the reference is foreign, otherwise null. */
export async function rejectForeignCustomer(id: unknown, tenantId: string): Promise<NextResponse | null> {
  return (await isForeignCustomer(id, tenantId)) ? NextResponse.json({ error: "Customer or vendor not found." }, { status: 400 }) : null;
}
