import mongoose from "mongoose";
import AllocationSchedule, {
  type IAllocationSchedule,
  type IAllocationTarget,
} from "@/models/finance/AllocationSchedule";
import JournalEntry from "@/models/finance/JournalEntry";
import { createPostedJournalEntry } from "@/lib/accounting/posting";
import { appendAudit } from "@/lib/audit/chain";
import { DOCUMENT_STATUS, VOUCHER_TYPE } from "@/lib/constants/statuses";

/**
 * §67.17 FIN-E07 / GT-FIN-E07: Driver-based shared-cost & recurring allocation engine.
 * Allocates integer-paise pool exactly (`sum(shares) === poolMinor`) with dimension tags
 * written into `journal_lines` and `ledger_balances`.
 */

export class AllocationError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AllocationError";
  }
}

export function splitPoolByWeights(
  poolMinor: number,
  targets: Array<{ weight: number }>,
): number[] {
  if (!Number.isSafeInteger(poolMinor) || poolMinor <= 0) {
    throw new AllocationError(400, "INVALID_POOL_AMOUNT", "Pool amount in minor units must be a positive integer.");
  }
  if (!targets.length) throw new AllocationError(400, "NO_TARGETS", "At least one allocation target is required.");
  for (const t of targets) {
    const w = Number(t.weight);
    if (!Number.isFinite(w) || w <= 0) {
      throw new AllocationError(400, "INVALID_WEIGHT", "Every allocation target weight must be a positive finite number.");
    }
  }
  const totalWeight = targets.reduce((s, t) => s + Number(t.weight), 0);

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

function allocationPeriodKey(frequency: IAllocationSchedule["frequency"], date: Date): string {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + 1;
  if (frequency === "once") return "ONCE";
  if (frequency === "quarterly") return `${y}-Q${Math.ceil(m / 3)}`;
  return `${y}-${String(m).padStart(2, "0")}`;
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
  if (!input.name?.trim()) throw new AllocationError(400, "NAME_REQUIRED", "Allocation schedule name is required.");
  if (!mongoose.isValidObjectId(input.targetAccountId) || !mongoose.isValidObjectId(input.offsetAccountId)) {
    throw new AllocationError(400, "INVALID_ACCOUNT_ID", "Valid target and offset account IDs are required.");
  }
  if (!input.targets?.length) throw new AllocationError(400, "NO_TARGETS", "At least one allocation target is required.");
  for (const t of input.targets) {
    if (!Number.isFinite(Number(t.weight)) || Number(t.weight) <= 0) {
      throw new AllocationError(400, "INVALID_WEIGHT", "Every allocation target weight must be a positive finite number.");
    }
  }
  const dup = await AllocationSchedule.exists({ tenantId, name: input.name.trim() });
  if (dup) throw new AllocationError(409, "DUPLICATE_SCHEDULE", `Allocation schedule "${input.name.trim()}" already exists.`);

  const doc = await AllocationSchedule.create({
    tenantId,
    name: input.name.trim(),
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
  if (!mongoose.isValidObjectId(scheduleId)) {
    throw new AllocationError(400, "INVALID_SCHEDULE_ID", "Invalid allocation schedule ID.");
  }
  const schedule = await AllocationSchedule.findOne({ _id: scheduleId, tenantId, active: true }).lean<IAllocationSchedule | null>();
  if (!schedule) throw new AllocationError(404, "ALLOCATION_NOT_FOUND", "Allocation schedule not found.");

  const periodKey = allocationPeriodKey(schedule.frequency, input.date);
  const periodRef = input.ref?.trim() || `ALLOC-${schedule.name}-${periodKey}`;
  const alreadyRun = await JournalEntry.exists({
    tenantId,
    status: DOCUMENT_STATUS.POSTED,
    "header.ref": periodRef,
  });
  if (alreadyRun) {
    throw new AllocationError(
      409,
      "ALLOCATION_ALREADY_RUN",
      `Allocation "${schedule.name}" has already been posted for ${periodKey} (${periodRef}).`,
    );
  }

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
      header: { journalType: "general", date: input.date, ref: periodRef },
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
    after: { poolMinor: input.poolMinor, periodKey, journalId: String(je._id) },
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

