import Organization from "@/models/admin/Organization";
import CrmAccount from "@/models/crm/Account";
import CrmCase from "@/models/crm/Case";
import CrmContract from "@/models/crm/Contract";
import CrmOpportunity from "@/models/crm/Opportunity";
import CrmQuote from "@/models/crm/Quote";
import SalesQuotation from "@/models/sales/SalesQuotation";
import { linkCrmAccountToParty, refreshPartyHealthForParty } from "@/lib/crm/crmKernel";
import type { KernelActor } from "@/lib/kernel/types";

/**
 * CRM-08 (Cross-module 11 pp. 5-8): CRM migration CM1..CM6:
 * - CM1: Deduplicate CrmAccounts into Party ("customer") & backfill partyId on Opp/Case/Contract
 * - CM2: Mirror historical CrmQuotes lacking SalesQuotation rows
 * - CM3: Flag active Contracts without Sales Subscription links
 * - CM4: Compute initial PartyHealth scores across all linked CRM accounts
 * - CM5/CM6: Enable `settings.kernel.crm.enabled = true` on `apply: true`
 */

export interface CrmMigrationReport {
  tenantId: string;
  dryRun: boolean;
  steps: {
    cm1_accountsLinkedToParty: number;
    cm1_childRecordsLinked: number;
    cm2_quotesMirroredToSales: number;
    cm3_contractsPendingSubscription: number;
    cm4_healthScoresComputed: number;
    cm5_kernelEnabled: boolean;
  };
}

export async function runCrmMigration(input: {
  tenantId: string;
  actor: KernelActor;
  apply?: boolean;
}): Promise<CrmMigrationReport> {
  const { tenantId, actor } = input;
  const apply = Boolean(input.apply);

  const [org, accounts, unlinkedOpps, unlinkedCases, unlinkedContracts, crmQuotes] = await Promise.all([
    Organization.findOne({ subdomain: tenantId }).select("settings.kernel.crm.enabled").lean<any>(),
    CrmAccount.find({ tenantId }).lean<any[]>(),
    CrmOpportunity.find({ tenantId, partyId: { $exists: false } }).select("_id account_id").lean<any[]>(),
    CrmCase.find({ tenantId, partyId: { $exists: false } }).select("_id account_id").lean<any[]>(),
    CrmContract.find({ tenantId, partyId: { $exists: false } }).select("_id account_id subscriptionId status").lean<any[]>(),
    CrmQuote.find({ tenantId }).lean<any[]>(),
  ]);

  let cm1Accounts = 0;
  const accountToParty = new Map<string, any>();

  for (const acc of accounts) {
    if (acc.partyId) {
      accountToParty.set(String(acc._id), acc.partyId);
      continue;
    }
    cm1Accounts += 1;
    if (apply) {
      const linked = await linkCrmAccountToParty({
        tenantId,
        companyName: acc.company_name,
        gstin: acc.tax_id,
        crmAccountId: String(acc._id),
        actorUserId: actor.id,
      });
      accountToParty.set(String(acc._id), linked.party._id);
    }
  }

  let cm1Children = 0;
  for (const o of unlinkedOpps) {
    if (accountToParty.has(String(o.account_id)) || !apply) {
      cm1Children += 1;
      if (apply && accountToParty.get(String(o.account_id))) {
        await CrmOpportunity.updateOne({ _id: o._id, tenantId }, { $set: { partyId: accountToParty.get(String(o.account_id)) } });
      }
    }
  }
  for (const c of unlinkedCases) {
    if (accountToParty.has(String(c.account_id)) || !apply) {
      cm1Children += 1;
      if (apply && accountToParty.get(String(c.account_id))) {
        await CrmCase.updateOne({ _id: c._id, tenantId }, { $set: { partyId: accountToParty.get(String(c.account_id)) } });
      }
    }
  }
  for (const ctr of unlinkedContracts) {
    if (accountToParty.has(String(ctr.account_id)) || !apply) {
      cm1Children += 1;
      if (apply && accountToParty.get(String(ctr.account_id))) {
        await CrmContract.updateOne({ _id: ctr._id, tenantId }, { $set: { partyId: accountToParty.get(String(ctr.account_id)) } });
      }
    }
  }

  let cm2Quotes = 0;
  for (const q of crmQuotes) {
    const exists = await SalesQuotation.exists({ tenantId, crmQuoteId: q._id });
    if (!exists) {
      cm2Quotes += 1;
      if (apply) {
        const partyId = accountToParty.get(String(q.account_id));
        await SalesQuotation.create({
          tenantId,
          quoteNumber: q.quote_number,
          ...(partyId ? { partyId } : {}),
          opportunityId: q.opportunity_id,
          crmQuoteId: q._id,
          quoteDate: q.createdAt ?? new Date(),
          expiryDate: q.validity_date,
          lineItems: (q.line_items ?? []).map((li: any) => ({
            name: String(li.item_name ?? "Item"),
            description: li.description,
            qty: Math.max(1, Number(li.quantity ?? 1)),
            unitPrice: Math.max(0, Number(li.unit_price ?? 0)),
            discount: Math.max(0, Number(li.discount_percent ?? 0)),
            discountMode: "percent",
            taxRate: Math.max(0, Number(li.tax_percent ?? 0)),
            lineTotal: Math.max(0, Number(li.line_total ?? 0)),
          })),
          subTotal: Number(q.grand_total ?? 0),
          taxTotal: Number(q.tax_total ?? 0),
          grandTotal: Number(q.grand_total ?? 0),
          status: "draft",
          createdBy: q.createdBy,
        } as any).catch(() => undefined);
      }
    }
  }

  const cm3PendingSub = await CrmContract.countDocuments({
    tenantId,
    status: { $in: ["Active", "Renewal Due", "Expiring"] },
    subscriptionId: { $exists: false },
  });

  let cm4Health = 0;
  if (apply) {
    const uniqueParties = new Set(Array.from(accountToParty.values()).map(String));
    for (const pid of uniqueParties) {
      await refreshPartyHealthForParty(tenantId, pid).catch(() => undefined);
      cm4Health += 1;
    }
    await Organization.updateOne({ subdomain: tenantId }, { $set: { "settings.kernel.crm.enabled": true } });
  } else {
    cm4Health = accounts.length;
  }

  return {
    tenantId,
    dryRun: !apply,
    steps: {
      cm1_accountsLinkedToParty: cm1Accounts,
      cm1_childRecordsLinked: cm1Children,
      cm2_quotesMirroredToSales: cm2Quotes,
      cm3_contractsPendingSubscription: cm3PendingSub,
      cm4_healthScoresComputed: cm4Health,
      cm5_kernelEnabled: apply ? true : Boolean(org?.settings?.kernel?.crm?.enabled),
    },
  };
}

