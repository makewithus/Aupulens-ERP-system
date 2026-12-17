import mongoose from "mongoose";
import Organization from "@/models/admin/Organization";
import Vendor from "@/models/admin/Vendor";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import StockTransfer from "@/models/inventory/StockTransfer";
import { PlatformApprovalPolicy } from "@/models/platform/ApprovalPolicy";
import PartyRole from "@/models/shared/PartyRole";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import type { KernelActor } from "@/lib/kernel/types";

/**
 * PRC-08 (Cross-module 05 pp. 5-7): Procurement migration PRM1..PRM4 per tenant:
 * - PRM1: Ensure `PartyRole(role: "vendor")` exists for supplier refs on POs, receipts, bills & Vendors
 * - PRM2: Backfill PO `receivedQty` & `billedQty` where links exist; mark unlinked historical POs `legacy: true`
 * - PRM3: Enable `settings.kernel.procurement.enabled = true` (flag gates Finance PO/bill menu redirects)
 * - PRM4: Seed `PlatformApprovalPolicy` requiring a 2nd approver for POs >= ₹1,00,000
 */

export interface ProcurementMigrationReport {
  tenantId: string;
  dryRun: boolean;
  steps: {
    prm1_vendorRolesAddedOrVerified: number;
    prm2_posRecomputed: number;
    prm2_posMarkedLegacy: number;
    prm3_kernelEnabled: boolean;
    prm4_approvalPolicyKey: string;
    prm4_approvalPolicySeeded: boolean;
  };
}

export async function runProcurementMigration(input: {
  tenantId: string;
  actor: KernelActor;
  apply?: boolean;
}): Promise<ProcurementMigrationReport> {
  const { tenantId, actor } = input;
  const apply = Boolean(input.apply);

  const [org, pos, vendors, bills, receipts, existingRoles, existingPolicy] = await Promise.all([
    Organization.findOne({ subdomain: tenantId }).select("settings.kernel.procurement.enabled").lean<any>(),
    PurchaseOrder.find({ tenantId }).lean<any[]>(),
    Vendor.find({ tenantId }).select("_id").lean<Array<{ _id: unknown }>>(),
    Invoice.find({ tenantId, moveType: "in_invoice", state: { $ne: DOCUMENT_STATUS.CANCELLED } })
      .select("_id partnerId vendorId purchaseOrderId poReference invoiceLines")
      .lean<any[]>(),
    StockTransfer.find({ tenantId, "header.operationType": "incoming" })
      .select("_id header")
      .lean<any[]>(),
    PartyRole.find({ tenantId, role: "vendor" }).select("partyId").lean<Array<{ partyId: unknown }>>(),
    PlatformApprovalPolicy.findOne({ tenantId, key: "purchase.order.above_1l" }).lean<any>(),
  ]);

  const knownVendorRoleIds = new Set(existingRoles.map((r) => String(r.partyId)));
  const candidateVendorIds = new Set<string>();
  for (const v of vendors) candidateVendorIds.add(String(v._id));
  for (const p of pos) {
    if (p.partyId) candidateVendorIds.add(String(p.partyId));
    if (p.partnerId) candidateVendorIds.add(String(p.partnerId));
  }
  for (const b of bills) {
    if (b.vendorId) candidateVendorIds.add(String(b.vendorId));
    if (b.partnerId) candidateVendorIds.add(String(b.partnerId));
  }
  for (const r of receipts) {
    if (r.header?.partnerId) candidateVendorIds.add(String(r.header.partnerId));
  }
  const missingRoleIds = [...candidateVendorIds].filter((id) => mongoose.isValidObjectId(id) && !knownVendorRoleIds.has(id));

  // Categorize legacy POs for PRM2
  const kTransfers = await InventoryTransfer.find({ tenantId, "source.type": "purchase.order", state: "done" })
    .select("source lines")
    .lean<any[]>();

  let recomputedCount = 0;
  let legacyMarkCount = 0;

  for (const po of pos) {
    const linkedBills = bills.filter(
      (b) => String(b.purchaseOrderId || "") === String(po._id) || (po.name && b.poReference === po.name),
    );
    const linkedTransfers = kTransfers.filter((t) => String(t.source?.id || "") === String(po._id));
    if (linkedBills.length > 0 || linkedTransfers.length > 0) {
      recomputedCount += 1;
    } else if (!po.legacy) {
      legacyMarkCount += 1;
    }
  }

  if (!apply) {
    return {
      tenantId,
      dryRun: true,
      steps: {
        prm1_vendorRolesAddedOrVerified: missingRoleIds.length,
        prm2_posRecomputed: recomputedCount,
        prm2_posMarkedLegacy: legacyMarkCount,
        prm3_kernelEnabled: Boolean(org?.settings?.kernel?.procurement?.enabled),
        prm4_approvalPolicyKey: "purchase.order.above_1l",
        prm4_approvalPolicySeeded: Boolean(existingPolicy),
      },
    };
  }

  // PRM1: Idempotent PartyRole vendor inserts
  let rolesInserted = 0;
  if (missingRoleIds.length > 0) {
    const ops = missingRoleIds.map((pid) => ({
      updateOne: {
        filter: { tenantId, partyId: new mongoose.Types.ObjectId(pid), role: "vendor" as const },
        update: { $setOnInsert: { tenantId, partyId: new mongoose.Types.ObjectId(pid), role: "vendor" as const, status: "active" as const, terms: { currency: "INR" } } },
        upsert: true,
      },
    }));
    const bulkRes = await PartyRole.bulkWrite(ops, { ordered: false });
    rolesInserted = (bulkRes.upsertedCount ?? 0) + (bulkRes.modifiedCount ?? 0);
  }

  // PRM2: Recompute PO receivedQty/billedQty from linked receipts & bills; else mark legacy
  let appliedRecompute = 0;
  let appliedLegacy = 0;
  for (const po of pos) {
    const linkedBills = bills.filter(
      (b) => String(b.purchaseOrderId || "") === String(po._id) || (po.name && b.poReference === po.name),
    );
    const linkedTransfers = kTransfers.filter((t) => String(t.source?.id || "") === String(po._id));

    if (linkedBills.length > 0 || linkedTransfers.length > 0) {
      const updates: Record<string, number> = {};
      const lines = Array.isArray(po.orderLines) ? po.orderLines : [];
      const updatedLines = lines.map((line: any) => {
        const prodId = String(line.itemId ?? line.productId);
        let rec = 0;
        for (const tr of linkedTransfers) {
          for (const tl of tr.lines ?? []) {
            if (String(tl.sourceLineId || "") === String(line._id) || String(tl.itemId) === prodId) {
              rec += Number(tl.qtyDone || tl.qtyDemand || 0);
            }
          }
        }
        let billed = 0;
        for (const bl of linkedBills) {
          for (const il of bl.invoiceLines ?? []) {
            if (String(il.poLineId || "") === String(line._id) || String(il.productId) === prodId) {
              billed += Number(il.quantity || 0);
            }
          }
        }
        return {
          ...line,
          receivedQty: Math.max(Number(line.receivedQty || 0), rec),
          billedQty: Math.max(Number(line.billedQty || 0), billed),
        };
      });
      await PurchaseOrder.updateOne(
        { _id: po._id, tenantId },
        { $set: { orderLines: updatedLines, partyId: po.partyId ?? po.partnerId } },
      );
      appliedRecompute += 1;
      void updates;
    } else if (!po.legacy) {
      await PurchaseOrder.updateOne(
        { _id: po._id, tenantId },
        { $set: { legacy: true, partyId: po.partyId ?? po.partnerId } },
      );
      appliedLegacy += 1;
    }
  }

  // PRM3: Enable `kernel.procurement.enabled`
  await Organization.updateOne(
    { subdomain: tenantId },
    { $set: { "settings.kernel.procurement.enabled": true } },
  );

  // PRM4: Seed PO >= ₹1 lakh 2nd-approver policy
  const actorOid = mongoose.isValidObjectId(actor.id) ? new mongoose.Types.ObjectId(actor.id) : new mongoose.Types.ObjectId();
  await PlatformApprovalPolicy.findOneAndUpdate(
    { tenantId, key: "purchase.order.above_1l" },
    {
      $setOnInsert: {
        tenantId,
        key: "purchase.order.above_1l",
        name: "Purchase Order > ₹1,00,000 Second Approver (PRM4)",
        docType: "purchase.order",
        description: "Requires a second approver for POs of ₹1,00,000 or more.",
        enabled: true,
        version: 1,
        createdBy: actorOid,
        levels: [
          {
            level: 1,
            when: { ">=": [{ var: "totals.amountTotal" }, 100000] },
            approvers: { role: "admin" },
            quorum: 1,
            label: "Finance / Admin 2nd approval above ₹1 lakh",
          },
        ],
      },
    },
    { upsert: true },
  );

  return {
    tenantId,
    dryRun: false,
    steps: {
      prm1_vendorRolesAddedOrVerified: rolesInserted,
      prm2_posRecomputed: appliedRecompute,
      prm2_posMarkedLegacy: appliedLegacy,
      prm3_kernelEnabled: true,
      prm4_approvalPolicyKey: "purchase.order.above_1l",
      prm4_approvalPolicySeeded: true,
    },
  };
}

