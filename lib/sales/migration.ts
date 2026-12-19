import mongoose from "mongoose";
import Organization from "@/models/admin/Organization";
import CrmQuote from "@/models/crm/Quote";
import InventoryTransfer from "@/models/inventory/InventoryTransfer";
import Product from "@/models/inventory/Product";
import Customer from "@/models/sales/Customer";
import DeliveryChallan from "@/models/sales/DeliveryChallan";
import SaleOrder from "@/models/sales/SaleOrder";
import SalesQuotation from "@/models/sales/SalesQuotation";
import Subscription from "@/models/sales/Subscription";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import ItemMaster from "@/models/shared/ItemMaster";
import Party from "@/models/shared/Party";
import PartyRole from "@/models/shared/PartyRole";
import type { KernelActor } from "@/lib/kernel/types";
import { createDocument } from "@/lib/kernel";
import { QUOTE_STATUS } from "@/lib/constants/statuses";
import { ensureDefaultLocations } from "@/lib/inventory/locations";

/**
 * SAL-08 (Cross-module 07 pp. 5-6): Idempotent Sales migration SM1..SM6 with dry-run report:
 * SM1 Customers -> Party (`customer` role) & backfill `partyId`
 * SM2 CRM quotes -> `sales.quote` (`SalesQuotation` w/ `crmQuoteId`, `opportunityId`)
 * SM3 Delivery challans: open -> `inventory.transfer` (`delivery`); all closed/migrated read-only
 * SM4 Backfill `SaleOrder.orderLines[].qtyDelivered` & `qtyInvoiced`
 * SM5 Re-point legacy `Product` IDs on orders/quotes to `ItemMaster`
 * SM6 Enable `Organization.settings.kernel.sales.enabled = true`
 */

export interface SalesMigrationReport {
  tenantId: string;
  dryRun: boolean;
  steps: {
    sm1CustomersLinked: number;
    sm1DocsBackfilled: number;
    sm2CrmQuotesCopied: number;
    sm3ChallansMigratedToDelivery: number;
    sm3ChallansMarkedLegacy: number;
    sm3UnmappedLinesSkipped?: number;
    sm4OrdersBackfilled: number;
    sm5OrderLinesRemappedToItemMaster: number;
    sm6KernelSalesEnabled: boolean;
  };
}

function mapCrmQuoteStatus(status: string): string {
  switch (status) {
    case "Pending Approval":
      return "pending_approval";
    case "Approved":
      return "approved";
    case "Sent":
    case "Viewed":
      return QUOTE_STATUS.SENT;
    case "Accepted":
      return QUOTE_STATUS.ACCEPTED;
    case "Rejected":
      return QUOTE_STATUS.REJECTED;
    case "Expired":
      return "expired";
    default:
      return QUOTE_STATUS.DRAFT;
  }
}

export async function runSalesMigration(input: {
  tenantId: string;
  actor: KernelActor;
  apply: boolean;
}): Promise<SalesMigrationReport> {
  const { tenantId, actor, apply } = input;
  const stats: SalesMigrationReport["steps"] = {
    sm1CustomersLinked: 0,
    sm1DocsBackfilled: 0,
    sm2CrmQuotesCopied: 0,
    sm3ChallansMigratedToDelivery: 0,
    sm3ChallansMarkedLegacy: 0,
    sm4OrdersBackfilled: 0,
    sm5OrderLinesRemappedToItemMaster: 0,
    sm6KernelSalesEnabled: false,
  };

  // SM1: Customers -> Party + partyId backfill
  const customers = await Customer.find({ tenantId }).lean<any[]>();
  const partyByCustomerId = new Map<string, mongoose.Types.ObjectId>();

  for (const cust of customers) {
    let party: any = await Party.findOne({
      tenantId,
      "legacyRefs.customerIds": String(cust._id),
      mergedInto: { $exists: false },
    })
      .select("_id")
      .lean();

    if (!party) {
      stats.sm1CustomersLinked += 1;
      if (apply) {
        const displayName = String(cust.header?.displayName || cust.header?.name || "Customer");
        party = await Party.create({
          tenantId,
          kind: cust.header?.is_company === false ? "individual" : "company",
          legalName: String(cust.header?.companyName || cust.header?.name || displayName),
          displayName,
          nameNorm: displayName.toLowerCase(),
          ...(cust.gstin
            ? {
                gstins: [
                  {
                    gstin: String(cust.gstin).toUpperCase(),
                    stateCode: String(cust.gstin).slice(0, 2) || "29",
                    status: "active",
                  },
                ],
              }
            : {}),
          emailPrimary: cust.contact_details?.email,
          phonePrimary: cust.contact_details?.phone,
          source: { module: "sales", legacyId: String(cust._id) },
          legacyRefs: { customerIds: [String(cust._id)], vendorIds: [], crmAccountIds: [], employeeIds: [] },
        } as any);
      }
    }

    if (party?._id) {
      partyByCustomerId.set(String(cust._id), party._id as mongoose.Types.ObjectId);
      if (apply) {
        await PartyRole.updateOne(
          { tenantId, partyId: party._id, role: "customer" },
          { $setOnInsert: { status: "active", terms: { currency: cust.currency || "INR" }, source: { module: "sales" } } },
          { upsert: true },
        );
      }
    }
  }

  for (const [custId, pOid] of partyByCustomerId.entries()) {
    const qNeed = await SalesQuotation.countDocuments({ tenantId, customerId: custId, partyId: { $exists: false } });
    const oNeed = await SaleOrder.countDocuments({ tenantId, "header.partnerId": custId, partyId: { $exists: false } });
    const iNeed = await SalesInvoice.countDocuments({ tenantId, customerId: custId, partyId: { $exists: false } });
    const sNeed = await Subscription.countDocuments({ tenantId, customerId: custId, partyId: { $exists: false } });
    stats.sm1DocsBackfilled += qNeed + oNeed + iNeed + sNeed;
    if (apply && (qNeed + oNeed + iNeed + sNeed > 0)) {
      await Promise.all([
        SalesQuotation.updateMany({ tenantId, customerId: custId, partyId: { $exists: false } }, { $set: { partyId: pOid } }),
        SaleOrder.updateMany({ tenantId, "header.partnerId": custId, partyId: { $exists: false } }, { $set: { partyId: pOid } }),
        SalesInvoice.updateMany({ tenantId, customerId: custId, partyId: { $exists: false } }, { $set: { partyId: pOid } }),
        Subscription.updateMany({ tenantId, customerId: custId, partyId: { $exists: false } }, { $set: { partyId: pOid } }),
      ]);
    }
  }

  // SM2: Copy unmigrated CrmQuote -> SalesQuotation
  const crmQuotes = await CrmQuote.find({ tenantId }).lean<any[]>();
  const existingCrmLinks = new Set(
    (await SalesQuotation.find({ tenantId, crmQuoteId: { $exists: true } }).select("crmQuoteId").lean<any[]>()).map((q) =>
      String(q.crmQuoteId),
    ),
  );
  for (const cq of crmQuotes) {
    if (existingCrmLinks.has(String(cq._id))) continue;
    stats.sm2CrmQuotesCopied += 1;
    if (apply) {
      const partyMatch = await Party.findOne({ tenantId, "legacyRefs.crmAccountIds": String(cq.account_id) })
        .select("_id legacyRefs.customerIds")
        .lean<any>();
      const mappedLines = (Array.isArray(cq.line_items) ? cq.line_items : []).map((li: any) => ({
        name: String(li.item_name ?? "Item"),
        description: li.description,
        qty: Math.max(1, Number(li.quantity ?? 1)),
        unitPrice: Math.max(0, Number(li.unit_price ?? 0)),
        discount: Math.max(0, Number(li.discount_percent ?? 0)),
        discountMode: "percent",
        taxRate: Math.max(0, Number(li.tax_percent ?? 0)),
        lineTotal: Math.max(0, Number(li.line_total ?? 0)),
      }));
      await SalesQuotation.create({
        tenantId,
        quoteNumber: cq.quote_number,
        ...(partyMatch?._id ? { partyId: partyMatch._id } : {}),
        ...(partyMatch?.legacyRefs?.customerIds?.[0] ? { customerId: partyMatch.legacyRefs.customerIds[0] } : {}),
        opportunityId: cq.opportunity_id,
        crmQuoteId: cq._id,
        quoteDate: cq.createdAt ?? new Date(),
        expiryDate: cq.validity_date,
        lineItems: mappedLines,
        totalDiscount: Number(cq.discount_total ?? 0),
        totalAmount: Number(cq.grand_total ?? 0),
        taxableAmount: Math.max(0, Number(cq.grand_total ?? 0) - Number(cq.tax_total ?? 0)),
        terms: cq.terms_and_conditions,
        status: mapCrmQuoteStatus(String(cq.status ?? "Draft")),
        createdBy: cq.createdBy ?? (mongoose.isValidObjectId(actor.id) ? new mongoose.Types.ObjectId(actor.id) : new mongoose.Types.ObjectId()),
      } as any);
    }
  }

  // SM3: Delivery challans (open -> Inventory delivery via kernel, closed/all marked legacy read-only)
  const challans = await DeliveryChallan.find({ tenantId, legacy: { $ne: true } }).lean<any[]>();
  const defaultLocs = challans.length > 0 && apply ? await ensureDefaultLocations(tenantId, undefined, actor.id) : null;
  const allItems = challans.length > 0 ? await ItemMaster.find({ tenantId }).select("_id uom legacyRefs").lean<any[]>() : [];
  const itemByLegacyProduct = new Map<string, any>();
  const itemById = new Map<string, any>();
  for (const im of allItems) {
    itemById.set(String(im._id), im);
    for (const pid of im.legacyRefs?.productIds ?? []) {
      itemByLegacyProduct.set(String(pid), im);
    }
  }
  let sm3UnmappedLinesSkipped = 0;

  for (const dc of challans) {
    const isOpen = dc.status === "pending" || dc.status === "issued";
    stats.sm3ChallansMarkedLegacy += 1;
    const rawItems = Array.isArray(dc.items) ? dc.items : [];
    const mappedLines: Array<Record<string, unknown>> = [];
    for (const it of rawItems) {
      if (!it.productId || !mongoose.isValidObjectId(String(it.productId))) {
        if (isOpen) sm3UnmappedLinesSkipped += 1;
        continue;
      }
      const matchedItem = itemById.get(String(it.productId)) ?? itemByLegacyProduct.get(String(it.productId));
      const targetItemId = matchedItem?._id ?? new mongoose.Types.ObjectId(String(it.productId));
      mappedLines.push({
        itemId: targetItemId,
        itemName: it.description,
        uom: it.unit || matchedItem?.uom?.base || "PCS",
        qtyDemand: Math.max(1, Number(it.quantity ?? 1)),
        qtyDone: 0,
        ...(defaultLocs
          ? {
              fromLocationId: defaultLocs.byKind.internal._id,
              toLocationId: defaultLocs.byKind.customer._id,
            }
          : {}),
      });
    }
    if (isOpen && mappedLines.length > 0) stats.sm3ChallansMigratedToDelivery += 1;
    if (apply) {
      let migratedTransferId: mongoose.Types.ObjectId | undefined;
      if (isOpen && defaultLocs && mappedLines.length > 0) {
        const created = await createDocument({
          tenantId,
          docType: "inventory.transfer",
          actor,
          idempotencyKey: `sm3-dc:${String(dc._id)}`,
          data: {
            number: `MIG-${dc.dcNumber}`,
            operation: "delivery",
            warehouseId: defaultLocs.warehouseId,
            scheduledAt: dc.createdAt ?? new Date(),
            source: { type: "delivery_challan", id: dc._id, number: dc.dcNumber },
            lines: mappedLines,
          },
        });
        migratedTransferId = (created.doc as any)._id as mongoose.Types.ObjectId;
      }
      await DeliveryChallan.updateOne(
        { _id: dc._id, tenantId },
        { $set: { legacy: true, ...(migratedTransferId ? { migratedToTransferId: migratedTransferId } : {}) } },
      );
    }
  }
  if (sm3UnmappedLinesSkipped > 0) {
    stats.sm3UnmappedLinesSkipped = sm3UnmappedLinesSkipped;
  }

  // SM4 & SM5: Backfill qtyDelivered/qtyInvoiced + remap Product IDs to ItemMaster
  const itemMasters = await ItemMaster.find({ tenantId }).select("_id legacyRefs").lean<any[]>();
  const itemByProductId = new Map<string, mongoose.Types.ObjectId>();
  for (const im of itemMasters) {
    for (const pid of im.legacyRefs?.productIds ?? []) {
      itemByProductId.set(String(pid), im._id as mongoose.Types.ObjectId);
    }
  }

  const orders = await SaleOrder.find({ tenantId });
  for (const ord of orders) {
    const [doneDeliveries, postedInvoices] = await Promise.all([
      InventoryTransfer.find({ tenantId, "source.type": "sales.order", "source.id": ord._id, state: "done" })
        .select("lines")
        .lean<any[]>(),
      SalesInvoice.find({ tenantId, salesOrderId: ord._id, status: { $ne: "cancelled" } })
        .select("lineItems")
        .lean<any[]>(),
    ]);
    let orderDirty = false;
    for (const line of ord.orderLines as any[]) {
      if (line.productId && itemByProductId.has(String(line.productId))) {
        const mappedId = itemByProductId.get(String(line.productId))!;
        if (String(line.productId) !== String(mappedId)) {
          stats.sm5OrderLinesRemappedToItemMaster += 1;
          if (apply) {
            line.productId = mappedId;
            orderDirty = true;
          }
        }
      }
      const delSum = doneDeliveries.reduce(
        (s, x) =>
          s +
          (x.lines ?? [])
            .filter(
              (xl: any) =>
                (xl.sourceLineId && String(xl.sourceLineId) === String(line._id)) ||
                (line.productId && String(xl.itemId) === String(line.productId)),
            )
            .reduce((ls: number, xl: any) => ls + Number(xl.qtyDone || xl.qtyDemand || 0), 0),
        0,
      );
      const invSum = postedInvoices.reduce(
        (s, inv) =>
          s +
          (inv.lineItems ?? [])
            .filter((il: any) => il.salesOrderLineId && String(il.salesOrderLineId) === String(line._id))
            .reduce((ls: number, il: any) => ls + Number(il.qty || 0), 0),
        0,
      );
      if (delSum > Number(line.qtyDelivered ?? 0) || invSum > Number(line.qtyInvoiced ?? 0)) {
        orderDirty = true;
        if (apply) {
          line.qtyDelivered = Math.max(Number(line.qtyDelivered ?? 0), delSum);
          line.qtyInvoiced = Math.max(Number(line.qtyInvoiced ?? 0), invSum);
        }
      }
    }
    if (orderDirty) {
      stats.sm4OrdersBackfilled += 1;
      if (apply) await ord.save();
    }
  }

  // SM5 fallback for quotes
  const quotes = await SalesQuotation.find({ tenantId });
  for (const q of quotes) {
    let dirty = false;
    for (const li of q.lineItems as any[]) {
      if (li.itemId && itemByProductId.has(String(li.itemId))) {
        const mappedId = itemByProductId.get(String(li.itemId))!;
        if (String(li.itemId) !== String(mappedId)) {
          stats.sm5OrderLinesRemappedToItemMaster += 1;
          if (apply) {
            li.itemId = mappedId;
            dirty = true;
          }
        }
      }
    }
    if (dirty && apply) await q.save();
  }

  // SM6: Enable kernel.sales.enabled
  if (apply) {
    await Organization.updateOne(
      { subdomain: tenantId },
      { $set: { "settings.kernel.sales.enabled": true } },
    );
    stats.sm6KernelSalesEnabled = true;
  } else {
    const org = await Organization.findOne({ subdomain: tenantId }).select("settings.kernel.sales.enabled").lean<any>();
    stats.sm6KernelSalesEnabled = Boolean(org?.settings?.kernel?.sales?.enabled);
  }

  // Ensure Product reference doesn't lint unused if future extension queries Products
  void Product;

  return {
    tenantId,
    dryRun: !apply,
    steps: stats,
  };
}

