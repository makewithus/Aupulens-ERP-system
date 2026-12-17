import mongoose from "mongoose";
import AllocationSchedule, {
  type IAllocationSchedule,
  type IAllocationTarget,
} from "@/models/finance/AllocationSchedule";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { appendAudit } from "@/lib/audit/chain";
import { VOUCHER_TYPE } from "@/lib/constants/statuses";

/**
 * §67.17 FIN-E07 / GT-FIN-E07: Driver-based shared-cost & recurring allocation engine.
 * Allocates integer-paise pool exactly (`sum(shares) === poolMinor`) with dimension tags
 * written into `journal_lines` and `ledger_balances`.
 */

export function splitPoolByWeights(
  poolMinor: number,
  targets: Array<{ weight: number }>,
): number[] {
  if (!Number.isSafeInteger(poolMinor) || poolMinor <= 0) {
    throw new Error("Pool amount in minor units must be a positive integer.");
  }
  if (!targets.length) throw new Error("At least one allocation target is required.");
  const totalWeight = targets.reduce((s, t) => s + Number(t.weight || 0), 0);
  if (totalWeight <= 0) throw new Error("Total driver weight must be positive.");

  const exacts = targets.map((t) => (poolMinor * Number(t.weight)) / totalWeight);
  const floors = exacts.map((x) => Math.floor(x));
  let remainder = poolMinor - floors.reduce((s, v) => s + v, 0);

  // Distribute rounding paise deterministically by largest fractional part
  const ranked = exacts
    .map((x, idx) => ({ idx, frac: x - floors[idx] }))
    .sort((a, b) => b.frac - a.frac || a.idx - b.idx);
  for (let i = 0; i < ranked.length && remainder > 0; i++, remainder--) {
    floors[ranked[i].idx] += 1;
  }
  return floors;
}

export async function createAllocationSchedule(
  tenantId: string,
  input: {
    name: string;
    targetAccountId: string;
    offsetAccountId: string;
    driverType: IAllocationSchedule["driverType"];
    frequency?: IAllocationSchedule["frequency"];
    targets: IAllocationTarget[];
    createdBy: string;
  },
): Promise<IAllocationSchedule> {
  const doc = await AllocationSchedule.create({
    tenantId,
    name: input.name,
    targetAccountId: new mongoose.Types.ObjectId(input.targetAccountId),
    offsetAccountId: new mongoose.Types.ObjectId(input.offsetAccountId),
    driverType: input.driverType,
    frequency: input.frequency ?? "monthly",
    targets: input.targets,
    createdBy: input.createdBy,
  });
  return doc.toObject();
}

export async function executeDriverAllocation(
  tenantId: string,
  scheduleId: string,
  input: { poolMinor: number; date: Date; ref?: string; userId: string },
): Promise<{ journalId: string; sharesMinor: Array<{ label: string; amountMinor: number; dimensions: Record<string, string> }> }> {
  const schedule = await AllocationSchedule.findOne({ _id: scheduleId, tenantId, active: true }).lean<IAllocationSchedule | null>();
  if (!schedule) throw new Error("Allocation schedule not found.");

  const splits = splitPoolByWeights(input.poolMinor, schedule.targets);
  const lineIds = [
    ...schedule.targets.map((t, idx) => ({
      accountId: schedule.targetAccountId,
      debit: splits[idx] / 100,
      credit: 0,
      label: `${schedule.name} (${t.label})`,
      dimensions: t.dimensions,
    })),
    {
      accountId: schedule.offsetAccountId,
      debit: 0,
      credit: input.poolMinor / 100,
      label: `${schedule.name} pool credit`,
    },
  ];

  const je = await createPostedJournalEntry(
    {
      tenantId,
      origin: "manual",
      voucherType: VOUCHER_TYPE.JOURNAL,
      header: { journalType: "general", date: input.date, ref: input.ref || `ALLOC-${schedule.name}` },
      lineIds,
      createdBy: input.userId,
    },
    null,
    { emitEvent: false },
  );

  await AllocationSchedule.updateOne(
    { _id: schedule._id, tenantId },
    { $set: { lastRunAt: new Date(), lastJournalId: je._id } },
  );
  await appendAudit({
    tenantId,
    objectType: "allocation_schedule",
    objectId: schedule._id,
    action: "run",
    actor: { kind: "user", id: input.userId },
    after: { poolMinor: input.poolMinor, journalId: String(je._id) },
  });

  return {
    journalId: String(je._id),
    sharesMinor: schedule.targets.map((t, i) => ({
      label: t.label,
      amountMinor: splits[i],
      dimensions: t.dimensions,
    })),
  };
}

