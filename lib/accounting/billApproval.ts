import type { ClientSession } from "mongoose";
import User from "@/models/auth/User";
import AccountingSettings from "@/models/finance/AccountingSettings";

export const SOLE_USER_NOTICE = "You are the only active user, so you approved your own bill. This is recorded in the audit log.";

/** COR-13: may the user who created a bill approve it? `amountMinor` is in rupees (paise), whatever the bill's currency. */
export async function billApprovalRule(tenantId: string, amountMinor: number, session: ClientSession | null = null): Promise<"second_person" | "within_limit" | "sole_user"> {
  const settings = await AccountingSettings.findOne({ tenantId }).select("journals.billApprovalMinor").session(session).lean<any>();
  const limit = Number(settings?.journals?.billApprovalMinor) || 0;
  if (limit > 0 && amountMinor <= limit) return "within_limit";
  return (await User.countDocuments({ tenantId, status: "active" }).session(session)) === 1 ? "sole_user" : "second_person";
}
