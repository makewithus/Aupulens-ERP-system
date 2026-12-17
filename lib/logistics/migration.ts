import Organization from "@/models/admin/Organization";
import CustomsClearance from "@/models/manufacturing/CustomsClearance";
import FreightProvider from "@/models/manufacturing/FreightProvider";
import LegacyShipment from "@/models/manufacturing/Shipment";
import AirFreight from "@/models/manufacturing/AirFreight";
import CustomsEntry from "@/models/logistics/CustomsEntry";
import LogisticsShipment from "@/models/logistics/LogisticsShipment";
import { upsertPartyWithRole } from "@/lib/masters/partyService";
import { computeTransitHours } from "@/lib/logistics/logisticsKernel";
import type { Actor } from "@/lib/accounting/postEvent";

/**
 * LOG-07 (Cross-module 13): Logistics migration LM1..LM4:
 * - LM1: FreightProviders -> Party + PartyRole("carrier")
 * - LM2: Legacy Manufacturing Shipments & AirFreight -> LogisticsShipment (computedTransitHours null unless real dates exist)
 * - LM3: Legacy CustomsClearance -> CustomsEntry
 * - LM4: Set Organization.settings.modules.logistics.enabled = true & settings.kernel.logistics.enabled = true
 */

export interface LogisticsMigrationReport {
  tenantId: string;
  dryRun: boolean;
  steps: {
    lm1_carriersLinked: number;
    lm2_shipmentsMigrated: number;
    lm3_customsEntriesMigrated: number;
    lm4_logisticsEnabled: boolean;
  };
}

export async function runLogisticsMigration(input: {
  tenantId: string;
  actor: Actor;
  apply?: boolean;
}): Promise<LogisticsMigrationReport> {
  const { tenantId, actor } = input;
  const apply = Boolean(input.apply);

  const [org, providers, legacyShipments, legacyAir, legacyClearances] = await Promise.all([
    Organization.findOne({ subdomain: tenantId }).select("settings.modules.logistics.enabled settings.kernel.logistics.enabled").lean<any>(),
    FreightProvider.find({ tenantId }).lean<any[]>(),
    LegacyShipment.find({ tenantId }).lean<any[]>(),
    AirFreight.find({ tenantId }).lean<any[]>(),
    CustomsClearance.find({ tenantId }).lean<any[]>(),
  ]);

  const carrierPartyByName = new Map<string, any>();
  let lm1Carriers = 0;

  for (const p of providers) {
    lm1Carriers += 1;
    if (apply) {
      const { party } = await upsertPartyWithRole({
        tenantId,
        legalName: p.providerName,
        email: p.contactEmail,
        phone: p.contactPhone,
        role: "carrier",
        source: { module: "freightProvider", legacyId: String(p._id) },
        actorUserId: actor.id,
        enrichFromGsp: false,
        createProposalOnFuzzy: false,
      });
      carrierPartyByName.set(String(p.providerName).trim().toLowerCase(), party._id);
    }
  }

  let lm2Shipments = 0;
  const shipmentByLegacyId = new Map<string, any>();

  for (const s of legacyShipments) {
    const exists = await LogisticsShipment.findOne({
      tenantId,
      $or: [{ legacyShipmentId: s._id }, { shipmentNumber: s.shipmentNumber }],
    })
      .select("_id")
      .lean<any>();
    if (exists) {
      shipmentByLegacyId.set(String(s._id), exists._id);
      continue;
    }
    lm2Shipments += 1;
    if (apply) {
      const carrierPartyId = carrierPartyByName.get(String(s.freightProvider || "").trim().toLowerCase());
      const transitHours = computeTransitHours({
        dispatchedAt: s.createdAt,
        deliveredAt: s.actualDelivery ? new Date(s.actualDelivery) : null,
      });
      const stateMap: Record<string, string> = {
        pending: "draft",
        "in-transit": "in_transit",
        customs: "customs_hold",
        delivered: "delivered",
        cancelled: "cancelled",
      };
      const created = await LogisticsShipment.create({
        tenantId,
        shipmentNumber: s.shipmentNumber,
        mode: s.shipmentType ?? "road",
        direction: "outbound",
        ...(carrierPartyId ? { carrierPartyId } : {}),
        origin: s.origin,
        destination: s.destination,
        awbNumber: s.trackingNumber,
        goodsValueMinor: Math.max(0, Math.round(Number(s.totalValue || 0) * 100)),
        currency: s.currency || "INR",
        state: (stateMap[String(s.status)] as any) || "draft",
        ...(s.actualDelivery ? { deliveredAt: new Date(s.actualDelivery) } : {}),
        ...(s.estimatedDelivery ? { estimatedDelivery: new Date(s.estimatedDelivery) } : {}),
        computedTransitHours: transitHours,
        hsCodes: (s.items ?? []).map((it: any) => it.hsCode).filter(Boolean),
        legacyShipmentId: s._id,
      });
      shipmentByLegacyId.set(String(s._id), created._id);
    }
  }

  for (const af of legacyAir) {
    const shNo = `AIR-${af.flightNumber}-${String(af._id).slice(-5)}`;
    const exists = await LogisticsShipment.exists({ tenantId, $or: [{ legacyShipmentId: af._id }, { shipmentNumber: shNo }] });
    if (exists) continue;
    lm2Shipments += 1;
    if (apply) {
      await LogisticsShipment.create({
        tenantId,
        shipmentNumber: shNo,
        mode: "air",
        direction: "outbound",
        origin: af.origin,
        destination: af.destination,
        awbNumber: af.flightNumber,
        dispatchedAt: af.departureTime,
        deliveredAt: af.arrivalTime,
        computedTransitHours: computeTransitHours({ dispatchedAt: af.departureTime, deliveredAt: af.arrivalTime }),
        state: af.status === "delivered" ? "delivered" : "in_transit",
        legacyShipmentId: af._id,
      });
    }
  }

  let lm3Customs = 0;
  for (const c of legacyClearances) {
    const exists = await CustomsEntry.exists({
      tenantId,
      $or: [{ legacyClearanceId: c._id }, { entryNumber: c.clearanceNumber }],
    });
    if (exists) continue;
    lm3Customs += 1;
    if (apply) {
      const bcdMinor = Math.max(0, Math.round(Number(c.totalDuty || 0) * 100));
      const igstMinor = Math.max(0, Math.round(Number(c.totalTax || 0) * 100));
      const mappedShipId = c.shipmentId ? shipmentByLegacyId.get(String(c.shipmentId)) : undefined;
      await CustomsEntry.create({
        tenantId,
        entryNumber: c.clearanceNumber,
        declarationType: c.declarationType ?? "import",
        ...(mappedShipId ? { shipmentId: mappedShipId } : {}),
        customsOffice: c.customsOffice,
        country: c.country || "IN",
        currency: c.currency || "INR",
        assessableValueMinor: Math.max(0, Math.round(Number(c.totalValue || 0) * 100)),
        bcdMinor,
        swsMinor: 0,
        igstMinor,
        totalLandedDutyMinor: bcdMinor,
        totalPayableMinor: bcdMinor + igstMinor,
        items: (c.items ?? []).map((it: any) => ({
          description: it.description,
          hsCode: it.hsCode,
          qty: Number(it.quantity || 0),
          assessableValueMinor: Math.max(0, Math.round(Number(it.value || 0) * 100)),
          bcdRate: Number(it.dutyRate || 0),
          swsRate: 0,
          igstRate: Number(it.taxRate || 0),
          bcdMinor: Math.max(0, Math.round(Number(it.dutyAmount || 0) * 100)),
          swsMinor: 0,
          igstMinor: Math.max(0, Math.round(Number(it.taxAmount || 0) * 100)),
        })),
        state: c.status === "approved" ? "cleared" : c.status === "rejected" ? "rejected" : "draft",
        legacyClearanceId: c._id,
      });
    }
  }

  if (apply) {
    await Organization.updateOne(
      { subdomain: tenantId },
      { $set: { "settings.modules.logistics.enabled": true, "settings.kernel.logistics.enabled": true } },
    );
  }

  return {
    tenantId,
    dryRun: !apply,
    steps: {
      lm1_carriersLinked: lm1Carriers,
      lm2_shipmentsMigrated: lm2Shipments,
      lm3_customsEntriesMigrated: lm3Customs,
      lm4_logisticsEnabled: apply
        ? true
        : Boolean(org?.settings?.modules?.logistics?.enabled || org?.settings?.kernel?.logistics?.enabled),
    },
  };
}

