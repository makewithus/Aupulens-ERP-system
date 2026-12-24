/**
 * A bank line that matches a "Categorized" banking rule posts by that rule: one journal, matched to the line in the same
 * transaction. No model and no agent setting is involved. "Recognized" rules only suggest, so their lines wait for a person.
 */
import BankStatement from "@/models/finance/BankStatement";
import JournalEntry from "@/models/finance/JournalEntry";
import { BANKING_RULE_ASSOCIATE_MODE, BANKING_RULE_TRANSACTION_HANDLING, DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { matchBankingRule } from "@/lib/aiRuntime/workflows/ai-02-ledger-classification/bankingRuleEngine";
import { getBankMatchWindows, matchBankLine } from "@/lib/accounting/bankReconcile";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { createPostedJournalEntry, type JournalPostingInput } from "@/lib/accounting/posting";
import { toMinor } from "@/lib/accounting/postingGuard";

type RuleLine = { _id: unknown; date: Date | string; payment_ref?: string; amount: number };

/** The journal a rule makes for one statement line. */
export function bankRuleJournal(input: { tenantId: string; statement: { _id: unknown; header: { name: string; journalId: unknown } }; line: RuleLine; rule: { ruleName: string; accountId: string }; createdBy: string }) {
  const { tenantId, statement, line, rule, createdBy } = input;
  const amount = Math.abs(toMinor(line.amount)) / 100;
  const deposit = Number(line.amount) > 0;
  const label = line.payment_ref || rule.ruleName;
  return {
    tenantId,
    origin: "banking" as const,
    voucherType: "journal" as const,
    header: { journalType: "bank" as const, date: new Date(line.date), ref: label },
    lineIds: [
      { accountId: statement.header.journalId, debit: deposit ? amount : 0, credit: deposit ? 0 : amount, label },
      { accountId: rule.accountId, debit: deposit ? 0 : amount, credit: deposit ? amount : 0, label: rule.ruleName },
    ] as JournalPostingInput["lineIds"],
    source: { eventId: String(line._id), eventType: "bank.rule", module: "banking", docId: String(statement._id), docNumber: statement.header.name },
    createdBy,
  };
}

export async function applyBankRules(tenantId: string, statementId: unknown, userId: string) {
  const statement = await BankStatement.findOne({ _id: statementId, tenantId }).lean<any>();
  const bankAccountId = statement.header.journalId;
  const { regularDays } = await getBankMatchWindows(tenantId);
  const held: Array<{ lineId: string; reason: string }> = [];
  let posted = 0;

  for (const line of statement.lineIds ?? []) {
    const amount = Math.abs(toMinor(line.amount)) / 100;
    if (line.isReconciled || !amount) continue;
    const rule = await matchBankingRule(tenantId, {
      description: line.payment_ref ?? "", amount, direction: line.amount > 0 ? "deposit" : "withdrawal", referenceNumber: line.chequeNumber,
    });
    if (!rule || rule.transactionHandling !== BANKING_RULE_TRANSACTION_HANDLING.CATEGORIZED) continue;
    if (rule.associateAccountsMode === BANKING_RULE_ASSOCIATE_MODE.CUSTOM && rule.associatedAccountIds.length && !rule.associatedAccountIds.includes(String(bankAccountId))) continue;
    const lineId = String(line._id);
    try {
      // Money already recorded waits for its match; the rule must not book it a second time.
      const day = +new Date(line.date);
      const recorded = await JournalEntry.exists({
        tenantId, status: DOCUMENT_STATUS.POSTED,
        "header.date": { $gte: new Date(day - regularDays * 86_400_000), $lte: new Date(day + regularDays * 86_400_000) },
        lineIds: { $elemMatch: { accountId: bankAccountId, reconciled: { $ne: true }, [line.amount > 0 ? "debit" : "credit"]: amount } },
      });
      if (recorded) {
        held.push({ lineId, reason: "An entry for this amount is already posted. Match it to this line." });
        continue;
      }
      await runFinancialTransaction(async (tx) => {
        const journal = await createPostedJournalEntry(bankRuleJournal({ tenantId, statement, line, rule, createdBy: userId }), tx);
        const bankLine = journal.lineIds.find((l: any) => String(l.accountId) === String(bankAccountId))!;
        await matchBankLine({ tenantId, userId, statementId: String(statement._id), lineId, journalEntryId: String(journal._id), journalLineId: String((bankLine as any)._id) }, tx);
      });
      posted++;
    } catch (error) {
      held.push({ lineId, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return { posted, held };
}
