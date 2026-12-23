/**
 * Opening loader (§65.3, MIG-08, D27): turns a project's staging into masters, ONE opening journal and the open-item,
 * stock and asset layers, on whatever database the default mongoose connection points at. MIG-09 runs it inside the
 * per-project sandbox database; MIG-10 will run it on the live one.
 *
 * - Accounts: a source balance (Tally ledger, template account) goes to the account its map names (`migration_maps`
 *   kind `account`, `{ from, to }`), else an Aupulens account with the same code, else a new 6-digit account of the
 *   class its Tally group implies (§65.4 group table; custom groups inherit) or its template row names. Debtor and
 *   creditor ledgers and template parties go to the AR/AP control account, broken down by party.
 * - Anything that cannot be posted where it is mapped (no class, a class of another nature, a party-tracked account
 *   without a party, a must-be-zero class) goes to the project's "Migration suspense" account (class `suspense`,
 *   6-digit). `mappedCode` keeps where the map put it, so the MIG-09 reconciliation shows the move on both accounts.
 * - The journal: `evaluateOpening` (COA-08a rules: party breakdown to the paisa, 1 April income/expense to retained
 *   earnings) checks the mapped lines; suspense and any source imbalance (to 999920) are added, and the whole posts
 *   once through `createPostedJournalEntry` (origin `opening_balance`, `journalType: "opening"`, dated the cutover).
 * - Open items become SalesInvoices / vendor bills with their residual and no journal (the opening journal holds
 *   the balance); stock becomes Stock rows and one opening StockMove per warehouse; assets become Asset records.
 * - `openingBlockers`: sign-off (and a dry run's pass) is refused while Migration suspense is not zero or open AR/AP
 *   items differ from the AR/AP control balances (AC-MIG-08a).
 * - Idempotent (MIG-10, §65.6): every record is written in its own transaction together with its `external_ids` key
 *   (connection = the project, `<objectType>:<source key>`), so a crashed or paused apply resumes by skipping what
 *   exists, and a plan built again reuses the accounts it created (`prior`), giving the same codes.
 * shortcut: history vouchers (Tally vouchers from the cutover on, template journal lines) are counted as skipped until
 * the history layer exists.
 */
import mongoose from "mongoose";
import { MigrationMap, MigrationProject, MigrationStaging } from "@/models/admin/MigrationV2";
import MigrationHistoryEntry from "@/models/admin/MigrationHistoryEntry";
import Account from "@/models/finance/Account";
import Asset from "@/models/finance/Asset";
import Invoice from "@/models/finance/Invoice";
import { SalesInvoice } from "@/models/sales/SalesInvoice";
import Customer from "@/models/sales/Customer";
import Vendor from "@/models/admin/Vendor";
import Product from "@/models/inventory/Product";
import Warehouse from "@/models/inventory/Warehouse";
import Stock from "@/models/inventory/Stock";
import StockMove from "@/models/inventory/StockMove";
import { evaluateOpening, openingChart } from "@/lib/accounting/openingBalances";
import { createPostedJournalEntry, type PostingTx } from "@/lib/accounting/posting";
import ExternalId from "@/models/shared/ExternalId";
import { runFinancialTransaction } from "@/lib/accounting/financialTransaction";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { getAccountBalances } from "@/lib/accounting/accountBalances";
import { resolveDepreciationExpenseAccount } from "@/lib/accounting/accumulatedDepreciation";
import { ageOpenItems } from "@/lib/analytics/metrics/ageing";
import { DOCUMENT_STATUS, PAYMENT_STATE, SALES_INVOICE_STATUS, STOCK_MOVE_STATUS } from "@/lib/constants/statuses";
import { stagedTallyTrialBalance } from "./tally";

export const MIGRATION_SUSPENSE_NAME = "Migration suspense";
const SUSPENSE_KEY = "#suspense";

/** §65.4 Tally predefined groups → default class; custom groups inherit from their parent. null = Migration suspense. */
export const TALLY_GROUP_CLASS: Record<string, string | null> = {
  "Capital Account": "share_capital",
  "Reserves & Surplus": "reserves",
  "Loans (Liability)": "borrowing",
  "Secured Loans": "borrowing",
  "Unsecured Loans": "borrowing",
  "Bank OD A/c": "borrowing",
  "Current Liabilities": "accrued_expense",
  "Sundry Creditors": "trade_payable",
  "Duties & Taxes": "tax_output",
  Provisions: "provision",
  "Fixed Assets": "ppe",
  Investments: "investment",
  "Current Assets": "other_receivable",
  "Sundry Debtors": "trade_receivable",
  "Stock-in-Hand": "inventory",
  "Deposits (Asset)": "deposit",
  "Loans & Advances (Asset)": "other_receivable",
  "Bank Accounts": "bank",
  "Cash-in-Hand": "cash",
  "Misc. Expenses (ASSET)": "other_receivable",
  "Sales Accounts": "revenue",
  "Direct Incomes": "other_income",
  "Indirect Incomes": "other_income",
  "Purchase Accounts": "material_cost",
  "Direct Expenses": "other_expense",
  "Indirect Expenses": "other_expense",
  "Suspense A/c": null,
  "Branch / Divisions": null,
};

export interface MigrationModels {
  Staging: typeof MigrationStaging;
  Map: typeof MigrationMap;
  Project: typeof MigrationProject;
}
export const LIVE_MIGRATION_MODELS: MigrationModels = { Staging: MigrationStaging, Map: MigrationMap, Project: MigrationProject };

export type PartyKind = "customer" | "vendor";
export type PartyDetails = Partial<Record<"pan" | "state" | "companyName" | "email" | "phone" | "mobile" | "street" | "city" | "zip", string>>;
export interface PartyRecord { key: string; name: string; kind: PartyKind; gstin: string | null; details?: PartyDetails }

/** The Customer a party becomes, from a migration project or a single-entity import (MIG-13, AC-MIG-13a). */
export function customerDoc(tenantId: string, by: mongoose.Types.ObjectId, p: PartyRecord, sourceKey: string) {
  const d = p.details ?? {};
  const set = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v)) as Partial<T>;
  const contact = set({ email: d.email?.toLowerCase(), phone: d.phone, mobile: d.mobile });
  const address = set({ street: d.street, city: d.city, state_name: d.state, zip: d.zip });
  return {
    tenantId, createdBy: by,
    header: { name: p.name, displayName: p.name, is_company: true, ...set({ companyName: d.companyName }) },
    ...set({ gstin: p.gstin ?? undefined, pan: d.pan?.toUpperCase() }),
    ...(Object.keys(contact).length ? { contact_details: contact } : {}),
    ...(Object.keys(address).length ? { address_tab: { type: "invoice" as const, ...address } } : {}),
    customFields: { migrationSourceKey: sourceKey },
    isActive: true,
  };
}

/** The Account a migrated or imported chart row becomes: always with its class (no AccountType path, MIG-13). */
export const accountDoc = (tenantId: string, a: { code: string; name: string; classId: string; description?: string | null }) => ({
  tenantId, code: a.code, name: a.name, accountName: a.name, accountClass: a.classId, classSource: "explicit", isActive: true, ...(a.description ? { description: a.description } : {}),
});
export interface OpenItem { kind: "invoice" | "bill"; party: string; number: string; date: string | null; dueDate: string | null; totalMinor: number; residualMinor: number; taxMinor: number }
export interface SourceBalance {
  key: string;
  name: string;
  netMinor: number;
  /** Class the source implies (Tally group default, template row class); null when it implies none. */
  classHint: string | null;
  party: { kind: PartyKind; gstin: string | null } | null;
  /** Where the map puts it, and where it posts (differs only when it cannot post there). */
  mappedCode: string;
  postedCode: string;
  reason: string | null;
}
export interface OpeningPlan {
  tenantId: string;
  projectId: string;
  projectName: string;
  goLiveDate: string;
  newAccounts: Array<{ key: string; code: string; name: string; classId: string }>;
  suspenseCode: string;
  sources: SourceBalance[];
  openItems: OpenItem[];
  parties: PartyRecord[];
  items: Array<{ code: string; name: string; unit: string | null; hsn: string | null; gstRate: number | null }>;
  stock: Array<{ item: string; warehouse: string; qty: number; valueMinor: number }>;
  assets: Array<{ code: string; name: string; costMinor: number; accDepMinor: number; putToUse: string; method: string; lifeYears: number; assetAccount: string; accDepAccount: string }>;
  historyOpenItems: OpenItem[];
  historyJournalLines: Array<{ key: string; voucherNo: string; date: string; account: string; party: string | null; debitMinor: number; creditMinor: number; narration: string }>;
  skipped: Record<string, { count: number; reason: string }>;
}

export class OpeningPlanError extends Error {
  constructor(readonly code: string, message: string, readonly details?: unknown) {
    super(message);
    this.name = "OpeningPlanError";
  }
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : v == null ? "" : String(v));
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const rupees = (minor: number) => minor / 100;
const day = (d: Date) => d.toISOString().slice(0, 10);
const sideOf = (element: string | null | undefined) => (element === "EQUITY" ? "LIABILITY" : element ?? null);

/** Reads the staging into a plan against the target database's chart. Writes nothing. */
export async function buildOpeningPlan(tenantId: string, projectId: string, models: MigrationModels = LIVE_MIGRATION_MODELS): Promise<OpeningPlan> {
  const project = await models.Project.findOne({ _id: projectId, tenantId }).lean();
  if (!project) throw new OpeningPlanError("PROJECT_NOT_FOUND", "Migration project not found.");
  if (!project.cutoverDate) throw new OpeningPlanError("CUTOVER_REQUIRED", "Set the project's cutover date (the day the books start in Aupulens).");
  const pid = project._id as mongoose.Types.ObjectId;
  const goLiveDate = day(project.cutoverDate);
  const rows = (entityType: string) => models.Staging.find({ tenantId, projectId: pid, entityType }).select("fields").lean().cursor();
  const skipped: OpeningPlan["skipped"] = {};
  const skip = (what: string, reason: string, n = 1) => {
    skipped[what] = { count: (skipped[what]?.count ?? 0) + n, reason };
  };

  // Target chart (codes in use) and the account map.
  const chart = await openingChart(tenantId);
  const byCode = new Map(chart.map((a) => [a.code, a]));
  const used = new Set(chart.map((a) => a.code));
  // Accounts an earlier (paused or crashed) apply of this project created, by source key: reused, never re-allocated.
  const codeById = new Map(chart.map((a) => [String(a.id), a.code]));
  const prior = new Map<string, string>();
  for (const x of await ExternalId.find({ tenantId, connectionId: pid, objectType: "account" }).select("externalId recordId").lean()) {
    const code = codeById.get(String(x.recordId));
    if (code) prior.set(x.externalId, code);
  }
  const map = await models.Map.findOne({ tenantId, projectId: pid, kind: "account" }).sort({ version: -1 }).lean();
  const mapTo = new Map(((map?.entries ?? []) as Array<{ from?: unknown; to?: unknown }>).map((e) => [str(e.from), str(e.to)]));
  const newAccounts: OpeningPlan["newAccounts"] = [];
  const newByCode = new Map<string, { classId: string }>();
  const allocate = (classId: string, name: string, key: string) => {
    const blocks = getAccountClass(classId as never)!.codeBlocks;
    const block = blocks[0];
    let next = Number(`${block}0001`);
    for (const c of used) if (c.startsWith(block) && /^\d{6}$/.test(c)) next = Math.max(next, Number(c) + 1);
    // A free 6-digit source code inside the class's blocks is kept (as MIG-13 imports do), so an Aupulens export
    // round-trips with the same codes (EXP-01); anything else takes the next code of the class's first block.
    const code = /^\d{6}$/.test(key) && !used.has(key) && blocks.includes(key.slice(0, 2)) ? key : String(next);
    used.add(code);
    newAccounts.push({ key, code, name, classId });
    newByCode.set(code, { classId });
    return code;
  };
  const classOfCode = (code: string) => newByCode.get(code)?.classId ?? byCode.get(code)?.classId ?? null;
  const controlCode = (classId: string) => chart.find((a) => a.classId === classId)?.code ?? null;

  const suspense = chart.find((a) => a.classId === "suspense" && a.name === MIGRATION_SUSPENSE_NAME);
  const suspenseCode = suspense?.code ?? prior.get(SUSPENSE_KEY) ?? allocate("suspense", MIGRATION_SUSPENSE_NAME, SUSPENSE_KEY);

  const sources: SourceBalance[] = [];
  const parties: OpeningPlan["parties"] = [];
  const openItems: OpenItem[] = [];
  const addSource = (s: Omit<SourceBalance, "mappedCode" | "postedCode" | "reason">) => {
    let mappedCode: string;
    let reason: string | null = null;
    if (s.party) {
      const control = controlCode(s.party.kind === "customer" ? "trade_receivable" : "trade_payable");
      mappedCode = control ?? suspenseCode;
      if (!control) reason = "NO_CONTROL_ACCOUNT";
    } else if (mapTo.has(s.key)) {
      mappedCode = mapTo.get(s.key)!;
      if (!classOfCode(mappedCode)) reason = "UNKNOWN_TARGET";
    } else if (prior.has(s.key)) mappedCode = prior.get(s.key)!;
    else if (/^\d{6}$/.test(s.key) && byCode.has(s.key)) mappedCode = s.key;
    else if (s.classHint && getAccountClass(s.classHint as never)) mappedCode = allocate(s.classHint, s.name, s.key);
    else {
      mappedCode = suspenseCode;
      reason = "UNMAPPED";
    }
    if (reason === "UNKNOWN_TARGET") return void sources.push({ ...s, mappedCode, postedCode: suspenseCode, reason });
    // Engine rules: what the map says cannot post there goes to Migration suspense (and shows in the recon).
    const cls = getAccountClass(classOfCode(mappedCode) as never);
    const hint = s.classHint ? getAccountClass(s.classHint as never) : null;
    if (!reason && mappedCode !== suspenseCode) {
      if (hint && cls && sideOf(hint.element) !== sideOf(cls.element)) reason = "WRONG_GROUP";
      else if (cls?.partyType && !s.party) reason = "PARTY_REQUIRED";
      else if (cls?.yearEnd === "MUST_BE_ZERO") reason = "NOT_ALLOWED";
    }
    sources.push({ ...s, mappedCode, postedCode: reason ? suspenseCode : mappedCode, reason });
  };

  // Tally: ledgers (TB at cutover = openings + vouchers dated before it) and stock items.
  const groupParent = new Map<string, string>();
  for await (const g of rows("group")) groupParent.set(str(g.fields.name), str(g.fields.parent));
  const groupClass = (group: string): { classId: string | null; party: PartyKind | null } => {
    for (let g = group, hops = 0; g && hops < 50; g = groupParent.get(g) ?? "", hops++) {
      if (g === "Sundry Debtors") return { classId: "trade_receivable", party: "customer" };
      if (g === "Sundry Creditors") return { classId: "trade_payable", party: "vendor" };
      if (g in TALLY_GROUP_CLASS) return { classId: TALLY_GROUP_CLASS[g], party: null };
    }
    return { classId: null, party: null };
  };
  const tb = await stagedTallyTrialBalance(tenantId, pid, { before: goLiveDate, model: models.Staging });
  for await (const l of rows("ledger")) {
    const f = l.fields;
    const name = str(f.name);
    const { classId, party } = groupClass(str(f.parent));
    const netMinor = tb.get(name) ?? 0;
    if (party) {
      parties.push({ key: name, name, kind: party, gstin: str(f.gstin) || null });
      for (const b of (f.bills ?? []) as Array<{ name: string; date: string | null; dueDate: string | null; amountMinor: number }>) {
        const amt = party === "customer" ? b.amountMinor : -b.amountMinor;
        if (amt > 0) openItems.push({ kind: party === "customer" ? "invoice" : "bill", party: name, number: b.name, date: b.date, dueDate: null, totalMinor: amt, residualMinor: amt, taxMinor: 0 });
      }
    }
    if (netMinor !== 0 || party) addSource({ key: name, name, netMinor, classHint: classId, party: party ? { kind: party, gstin: str(f.gstin) || null } : null });
  }
  const tallyVouchersAfter = await models.Staging.countDocuments({ tenantId, projectId: pid, entityType: "voucher", "fields.date": { $gte: goLiveDate } });
  if (tallyVouchersAfter) skip("voucher", "dated on or after the cutover: enter them in Aupulens (history layer comes later)", tallyVouchersAfter);
  const items: OpeningPlan["items"] = [];
  const stock: OpeningPlan["stock"] = [];
  for await (const it of rows("stock_item")) {
    const f = it.fields;
    items.push({ code: str(f.name), name: str(f.name), unit: str(f.baseUnit) || null, hsn: null, gstRate: null });
    const qty = Number((f.openingQty as { qty?: string } | null)?.qty ?? 0);
    if (qty || num(f.openingValueMinor)) stock.push({ item: str(f.name), warehouse: "Main Location", qty, valueMinor: num(f.openingValueMinor) });
  }

  // Templates.
  for await (const a of rows("account")) {
    const f = a.fields;
    addSource({ key: str(f.code), name: str(f.name), netMinor: num(f.openingMinor), classHint: str(f.class) || null, party: null });
  }
  for await (const p of rows("party")) {
    const f = p.fields;
    const kind = f.kind === "vendor" ? "vendor" : "customer";
    const details = Object.fromEntries((["pan", "state", "companyName", "email", "phone", "mobile", "street", "city", "zip"] as const).map((k) => [k, str(f[k])]).filter(([, v]) => v));
    parties.push({ key: str(f.code), name: str(f.name), kind, gstin: str(f.gstin) || null, details });
    addSource({ key: str(f.code), name: str(f.name), netMinor: num(f.openingMinor), classHint: kind === "customer" ? "trade_receivable" : "trade_payable", party: { kind, gstin: str(f.gstin) || null } });
  }
  const historyOpenItems: OpenItem[] = [];
  for await (const o of rows("open_item")) {
    const f = o.fields;
    const item: OpenItem = { kind: f.kind === "bill" ? "bill" : "invoice", party: str(f.party), number: str(f.number), date: str(f.date) || null, dueDate: str(f.dueDate) || null, totalMinor: num(f.totalMinor), residualMinor: f.history === true ? 0 : num(f.residualMinor), taxMinor: num(f.taxMinor) };
    if (f.history === true) {
      historyOpenItems.push(item);
      continue;
    }
    openItems.push(item);
  }
  for await (const i of rows("item")) items.push({ code: str(i.fields.code), name: str(i.fields.name), unit: str(i.fields.unit) || null, hsn: str(i.fields.hsn) || null, gstRate: typeof i.fields.gstRate === "number" ? i.fields.gstRate : null });
  for await (const s of rows("stock")) stock.push({ item: str(s.fields.item), warehouse: str(s.fields.warehouse), qty: num(s.fields.qty), valueMinor: num(s.fields.valueMinor) });
  const assets: OpeningPlan["assets"] = [];
  for await (const a of rows("asset")) {
    const f = a.fields;
    assets.push({ code: str(f.code), name: str(f.name), costMinor: num(f.costMinor), accDepMinor: Math.abs(num(f.accDepMinor)), putToUse: str(f.putToUse), method: str(f.method) || "linear", lifeYears: num(f.lifeYears), assetAccount: str(f.assetAccount), accDepAccount: str(f.accDepAccount) });
  }
  const historyJournalLines: OpeningPlan["historyJournalLines"] = [];
  let histSeq = 0;
  for await (const j of rows("journal_line")) {
    const f = j.fields;
    const dStr = str(f.date);
    const isHist = project.strategy === "history" || f.history === true || (Boolean(dStr) && dStr < goLiveDate);
    if (!isHist) {
      skip("journal_line", "dated on or after the cutover without history=Yes");
      continue;
    }
    histSeq += 1;
    historyJournalLines.push({
      key: `${str(f.voucherNo)}:${dStr}:${histSeq}:${str(f.account)}`,
      voucherNo: str(f.voucherNo),
      date: dStr,
      account: str(f.account),
      party: str(f.party) || null,
      debitMinor: Math.max(0, num(f.debitMinor)),
      creditMinor: Math.max(0, num(f.creditMinor)),
      narration: str(f.narration),
    });
  }

  return { tenantId, projectId: String(pid), projectName: project.name, goLiveDate, newAccounts, suspenseCode, sources, openItems, parties, items, stock, assets, historyOpenItems, historyJournalLines, skipped };
}

/** Source TB by the account the map names (before engine rules): the "source" side of the MIG-09 TB check. */
export function expectedTrialBalance(plan: OpeningPlan): Map<string, number> {
  const tb = new Map<string, number>();
  for (const s of plan.sources) if (s.netMinor) tb.set(s.mappedCode, (tb.get(s.mappedCode) ?? 0) + s.netMinor);
  return tb;
}

/** The opening documents an apply created, by kind. */
export interface OpeningResult {
  journalId: string | null;
  differenceMinor: number;
  suspenseMinor: number;
  nominalMoved: Array<{ code: string; amountMinor: number }>;
  created: Record<string, number>;
  partyIds: Record<string, string>;
}

/** Thrown between two records when an apply's budget is spent; the next apply resumes from `external_ids`. */
export class ApplyPausedError extends Error {
  constructor() {
    super("The commit slice's budget is spent; the next slice resumes it.");
    this.name = "ApplyPausedError";
  }
}

/** Limits one apply (a commit slice): records to write and a wall-clock deadline (ms epoch). */
export interface ApplyBudget {
  writesLeft?: number;
  deadline?: number;
}

/** Order of the keyed records, also the reverse order a full rollback deletes in (§65.6). */
export const MIGRATION_OBJECT_ORDER = ["account", "customer", "vendor", "vendor_partner", "journal", "invoice", "bill", "product", "warehouse", "stock", "stock_move", "asset", "history_invoice", "history_bill", "history_entry"] as const;

/**
 * Writes the plan on the default connection's database: accounts, masters, the opening journal, the layers.
 * Each record and its `external_ids` key commit together; records already keyed for this project are skipped.
 */
export async function applyOpeningPlan(plan: OpeningPlan, userId: string, budget: ApplyBudget = {}): Promise<OpeningResult> {
  const { tenantId } = plan;
  const by = new mongoose.Types.ObjectId(mongoose.isValidObjectId(userId) ? userId : undefined);
  const tag = `mig:${plan.projectId}`;
  const created: Record<string, number> = {};
  const count = (k: string, n = 1) => (created[k] = (created[k] ?? 0) + n);
  const pid = new mongoose.Types.ObjectId(plan.projectId);
  const done = new Map<string, string>();
  for await (const x of ExternalId.find({ tenantId, connectionId: pid }).select("objectType externalId recordId").lean().cursor()) done.set(`${x.objectType}:${x.externalId}`, String(x.recordId));
  const once = async (objectType: (typeof MIGRATION_OBJECT_ORDER)[number], key: string, model: string, create: (session: mongoose.ClientSession | undefined, tx: PostingTx | null) => Promise<{ _id: unknown }>) => {
    const k = `${objectType}:${key}`;
    const hit = done.get(k);
    if (hit) return hit;
    if ((budget.writesLeft !== undefined && budget.writesLeft-- <= 0) || (budget.deadline !== undefined && Date.now() > budget.deadline)) throw new ApplyPausedError();
    const id = await runFinancialTransaction(async (tx) => {
      const rec = await create(tx?.session, tx);
      await ExternalId.create([{ tenantId, connectionId: pid, objectType, externalId: key, model, recordId: rec._id }], { session: tx?.session });
      return String(rec._id);
    });
    done.set(k, id);
    count(objectType);
    return id;
  };
  const mk = async (M: unknown, doc: object, session?: mongoose.ClientSession) => (await (M as mongoose.Model<object>).create([doc], { session }))[0];

  for (const a of plan.newAccounts) {
    await once("account", a.key, "Account", (s) => mk(Account, accountDoc(tenantId, a), s));
  }
  const accountId = new Map((await openingChart(tenantId)).map((a) => [a.code, a.id]));

  // Parties: customers, vendors (+ the Customer projection vendor bills point at, as the v1 importer does).
  const partyIds: Record<string, string> = {};
  const billPartner: Record<string, mongoose.Types.ObjectId> = {};
  for (const p of plan.parties) {
    const header = { name: p.name, displayName: p.name, is_company: true };
    if (p.kind === "customer") {
      partyIds[`customer:${p.key}`] = await once("customer", p.key, "Customer", (s) => mk(Customer, customerDoc(tenantId, by, p, `${tag}:${p.key}`), s));
    } else {
      partyIds[`vendor:${p.key}`] = await once("vendor", p.key, "Vendor", (s) => mk(Vendor, { tenantId, name: p.name, category: "Migrated" }, s));
      const proj = await once("vendor_partner", p.key, "Customer", (s) => mk(Customer, { tenantId, createdBy: by, header, customFields: { migrationPartnerType: "vendor", migrationSourceKey: `${tag}:${p.key}` }, isActive: true }, s));
      billPartner[p.key] = new mongoose.Types.ObjectId(proj);
    }
  }

  // The journal: mapped lines checked by evaluateOpening; suspense and the source imbalance added after.
  const byAccount = new Map<string, { net: number; parties: Array<{ partyId: string; amountMinor: number; ref?: string; date?: string; dueDate?: string }> }>();
  let suspenseMinor = 0;
  for (const s of plan.sources) {
    if (s.postedCode === plan.suspenseCode) {
      suspenseMinor += s.netMinor;
      continue;
    }
    const id = accountId.get(s.postedCode);
    if (!id) throw new OpeningPlanError("ACCOUNT_MISSING", `Account ${s.postedCode} is not in the chart.`);
    const row = byAccount.get(id) ?? { net: 0, parties: [] };
    row.net += s.netMinor;
    if (s.party && s.netMinor) {
      const partyId = partyIds[`${s.party.kind}:${s.key}`];
      const sign = s.party.kind === "customer" ? 1 : -1;
      let rest = s.netMinor;
      for (const o of plan.openItems.filter((x) => x.party === s.key && (x.kind === "invoice") === (s.party!.kind === "customer"))) {
        const amt = sign * o.residualMinor;
        if (!amt) continue;
        row.parties.push({ partyId, amountMinor: amt, ref: o.number, ...(o.date ? { date: o.date } : {}), ...(o.dueDate ? { dueDate: o.dueDate } : {}) });
        rest -= amt;
      }
      if (rest) row.parties.push({ partyId, amountMinor: rest, ref: "On account" });
    }
    byAccount.set(id, row);
  }
  const lines = [...byAccount].map(([id, r]) => ({ accountId: id, debitMinor: Math.max(r.net, 0), creditMinor: Math.max(-r.net, 0), ...(r.parties.length ? { parties: r.parties } : {}) }));
  const ev = await evaluateOpening(tenantId, { goLiveDate: plan.goLiveDate, lines, confirmNominalToRetained: true });
  const differenceMinor = plan.sources.reduce((t, s) => t + s.netMinor, 0);
  const issues = ev.issues.filter((i) => i.code !== "OPENING_DIFFERENCE_ACCOUNT");
  if (issues.length && !done.has("journal:opening")) throw new OpeningPlanError("OPENING_NOT_READY", "The opening journal cannot be posted.", issues);
  const chart = await openingChart(tenantId);
  const diffAccount = chart.find((a) => a.classId === "opening_difference");
  const lineIds = ev.lineIds.filter((l) => !ev.differenceAccount || l.accountId !== ev.differenceAccount.id);
  const side = (net: number) => (net > 0 ? { debit: rupees(net), credit: 0 } : { debit: 0, credit: rupees(-net) });
  if (suspenseMinor) lineIds.push({ accountId: accountId.get(plan.suspenseCode)!, label: "Migration suspense: balances not mapped to an account", ...side(suspenseMinor) });
  if (differenceMinor) {
    if (!diffAccount) throw new OpeningPlanError("OPENING_DIFFERENCE_ACCOUNT", "The source trial balance does not balance and there is no opening-difference account.");
    lineIds.push({ accountId: diffAccount.id, label: "Source trial balance difference (clear before the first close)", ...side(-differenceMinor) });
  }
  let journalId: string | null = done.get("journal:opening") ?? null;
  if (lineIds.length || journalId) {
    journalId = await once("journal", "opening", "JournalEntry", (_s, tx) =>
      createPostedJournalEntry({
        tenantId, voucherType: "journal", origin: "opening_balance",
        header: { date: new Date(`${plan.goLiveDate}T00:00:00+05:30`), journalType: "opening", ref: `Migration ${plan.projectName}: opening at ${plan.goLiveDate}` },
        lineIds, createdBy: by,
      }, tx, { emitEvent: false }),
    );
  }

  // Open items: documents with their residual and no journal.
  for (const o of plan.openItems) {
    const date = o.date ? new Date(`${o.date}T00:00:00+05:30`) : new Date(`${plan.goLiveDate}T00:00:00+05:30`);
    const dueDate = o.dueDate ? new Date(`${o.dueDate}T00:00:00+05:30`) : date;
    if (o.kind === "invoice") {
      const customerId = partyIds[`customer:${o.party}`];
      if (!customerId) continue;
      const total = rupees(o.totalMinor);
      const paid = o.totalMinor - o.residualMinor;
      await once("invoice", `${o.party}:${o.number}`, "SalesInvoice", (s) => mk(SalesInvoice, {
        tenantId, number: o.number, customerId, invoiceDate: date, dueDate,
        items: [{ name: `Opening balance ${o.number}`, qty: 1, unitPrice: total, lineTotal: total }],
        taxableAmount: rupees(o.totalMinor - o.taxMinor), totalAmount: total,
        ...(o.taxMinor ? { taxes: { gstBreakup: [{ label: "GST", amount: rupees(o.taxMinor) }] } } : {}),
        // A paid part before migration is a historical row (no paymentId): counted, read-only (MA-1).
        payments: paid > 0 ? [{ amount: rupees(paid), mode: "opening", notes: "Paid before migration", date }] : [],
        status: paid > 0 ? SALES_INVOICE_STATUS.PARTIALLY_PAID : SALES_INVOICE_STATUS.SAVED,
      }, s));
    } else {
      const partnerId = billPartner[o.party];
      if (!partnerId) continue;
      await once("bill", `${o.party}:${o.number}`, "Invoice", (s) => mk(Invoice, {
        tenantId, name: o.number, migrationOriginalBillNumber: o.number, moveType: "in_invoice", state: DOCUMENT_STATUS.POSTED,
        partnerId, vendorId: partyIds[`vendor:${o.party}`], invoiceDate: date, dueDate,
        amountTotal: rupees(o.totalMinor), amountResidual: rupees(o.residualMinor),
        paymentState: o.residualMinor < o.totalMinor ? PAYMENT_STATE.PARTIAL : PAYMENT_STATE.NOT_PAID,
      }, s));
    }
  }

  // Stock: products, warehouses, Stock rows (on-hand) and one opening move per warehouse carrying the value.
  const productId = new Map<string, mongoose.Types.ObjectId>();
  for (const i of plan.items) {
    const id = await once("product", i.code, "Product", (s) => mk(Product, { tenantId, createdBy: by, header: { name: i.name }, tab_general_information: { type: "consu", default_code: i.code, ...(i.unit ? { uom: i.unit } : {}), ...(i.hsn ? { hsnSacCode: i.hsn } : {}), ...(i.gstRate != null ? { gstRate: i.gstRate } : {}) } }, s));
    productId.set(i.code, new mongoose.Types.ObjectId(id));
  }
  const warehouses = [...new Set(plan.stock.map((s) => s.warehouse))];
  for (const [n, w] of warehouses.entries()) {
    const whId = await once("warehouse", w, "Warehouse", (s) => mk(Warehouse, { tenantId, warehouseCode: `MIG-${n + 1}`, name: w, capacity: 0, createdBy: by }, s));
    const lines = plan.stock.filter((s) => s.warehouse === w && productId.has(s.item));
    for (const s of lines) {
      await once("stock", `${s.item}@${w}`, "Stock", (ss) => mk(Stock, { tenantId, product: productId.get(s.item), quantity: s.qty, type: "in", warehouse: w, reference: `MIG-OPENING-${plan.goLiveDate}`, notes: "Opening stock (migration)", createdBy: by, migrationSourceKey: `${tag}:${s.item}:${w}` }, ss));
    }
    await once("stock_move", w, "StockMove", (ss) => mk(StockMove, {
      tenantId, reference: `MIG-OPENING-${plan.goLiveDate}-${n + 1}`, moveType: "incoming", effectiveDate: new Date(`${plan.goLiveDate}T00:00:00+05:30`),
      destinationLocation: { warehouseId: new mongoose.Types.ObjectId(whId), warehouseName: w }, // Terminal state: its accounting is the opening journal's inventory line, so nothing posts it again (and CH-09 counts it).
      moveStatus: STOCK_MOVE_STATUS.ACCOUNTING_CREATED,
      lines: lines.map((s) => ({ productId: productId.get(s.item), productName: s.item, demand: s.qty, done: s.qty, unitCost: s.qty ? rupees(s.valueMinor) / s.qty : 0, totalValue: rupees(s.valueMinor) })),
      valuation: { totalValue: rupees(lines.reduce((t, s) => t + s.valueMinor, 0)) },
    }, ss));
  }

  // Assets.
  for (const a of plan.assets) {
    // The row names source account codes: resolve them as their balances were posted.
    const codeOf = (k: string) => plan.sources.find((x) => x.key === k)?.postedCode ?? k;
    const assetAccountId = accountId.get(codeOf(a.assetAccount));
    const accumulatedDepreciationAccountId = accountId.get(codeOf(a.accDepAccount));
    if (!assetAccountId || !accumulatedDepreciationAccountId) throw new OpeningPlanError("ASSET_ACCOUNT_MISSING", `Asset ${a.code}: accounts ${a.assetAccount} / ${a.accDepAccount} are not in the chart.`);
    // The register names no expense account: use the company's own. Without one the contra is kept and posting asks for it.
    const depreciationAccountId = (await resolveDepreciationExpenseAccount(tenantId, String(accumulatedDepreciationAccountId))) ?? accumulatedDepreciationAccountId;
    await once("asset", a.code, "Asset", (s) => mk(Asset, {
      tenantId, name: a.name, purchaseDate: new Date(`${a.putToUse}T00:00:00+05:30`), originalValue: rupees(a.costMinor), durationYears: a.lifeYears,
      method: a.method === "degressive" ? "degressive" : "linear", openingAccumulatedDepreciation: rupees(a.accDepMinor),
      accounts: { assetAccountId, depreciationAccountId, accumulatedDepreciationAccountId }, status: DOCUMENT_STATUS.POSTED, migrationSourceKey: `${tag}:${a.code}`,
    }, s));
  }

  // Read-only prior-period history layer: never alters opening_balance, ledger_balances, or open AR/AP.
  for (const o of plan.historyOpenItems ?? []) {
    const date = o.date ? new Date(`${o.date}T00:00:00+05:30`) : new Date(`${plan.goLiveDate}T00:00:00+05:30`);
    const dueDate = o.dueDate ? new Date(`${o.dueDate}T00:00:00+05:30`) : date;
    const total = rupees(o.totalMinor);
    if (o.kind === "invoice") {
      const customerId = partyIds[`customer:${o.party}`];
      if (!customerId) continue;
      await once("history_invoice", `${o.party}:${o.number}`, "SalesInvoice", (s) => mk(SalesInvoice, {
        tenantId, number: o.number, customerId, invoiceDate: date, dueDate, isHistoryOnly: true,
        items: [{ name: `Historical invoice ${o.number}`, qty: 1, unitPrice: total, lineTotal: total }],
        taxableAmount: rupees(o.totalMinor - o.taxMinor), totalAmount: total,
        ...(o.taxMinor ? { taxes: { gstBreakup: [{ label: "GST", amount: rupees(o.taxMinor) }] } } : {}),
        payments: [{ amount: total, mode: "history", notes: "Prior-period history (read-only)", date }],
        status: SALES_INVOICE_STATUS.PAID,
      }, s));
    } else {
      const partnerId = billPartner[o.party];
      if (!partnerId) continue;
      await once("history_bill", `${o.party}:${o.number}`, "Invoice", (s) => mk(Invoice, {
        tenantId, name: o.number, migrationOriginalBillNumber: o.number, moveType: "in_invoice", state: DOCUMENT_STATUS.POSTED, isHistoryOnly: true,
        partnerId, vendorId: partyIds[`vendor:${o.party}`], invoiceDate: date, dueDate,
        amountTotal: total, amountResidual: 0, paymentState: PAYMENT_STATE.PAID,
      }, s));
    }
  }
  const codeOfAny = (k: string) => plan.sources.find((x) => x.key === k)?.postedCode ?? k;
  for (const h of plan.historyJournalLines ?? []) {
    const accId = accountId.get(codeOfAny(h.account)) ?? accountId.get(h.account);
    if (!accId || (!h.debitMinor && !h.creditMinor)) continue;
    const partyId = h.party ? (partyIds[`customer:${h.party}`] ?? billPartner[h.party] ?? null) : null;
    await once("history_entry", h.key, "MigrationHistoryEntry", (s) => mk(MigrationHistoryEntry, {
      tenantId, projectId: pid, cutoverDate: plan.goLiveDate, voucherNo: h.voucherNo, date: h.date,
      accountId: new mongoose.Types.ObjectId(accId),
      ...(partyId && mongoose.isValidObjectId(String(partyId)) ? { partyId: new mongoose.Types.ObjectId(String(partyId)) } : {}),
      debitMinor: h.debitMinor, creditMinor: h.creditMinor, narration: h.narration,
    }, s));
  }

  return {
    journalId,
    differenceMinor,
    suspenseMinor,
    nominalMoved: ev.nominalProposal?.confirmed ? ev.nominalProposal.targets.map((t) => ({ code: t.code, amountMinor: t.amountMinor })) : [],
    created,
    partyIds,
  };
}

/** Why sign-off (or a dry run's pass) is refused: Migration suspense not zero, AR/AP open items not tied (AC-MIG-08a). */
export async function openingBlockers(tenantId: string, suspenseCode: string) {
  const [balances, ar, ap] = await Promise.all([getAccountBalances(tenantId, { allTime: true, includeInactive: true }), ageOpenItems(tenantId, "ar"), ageOpenItems(tenantId, "ap")]);
  const sumClass = (cls: string) => balances.accounts.filter((a) => a.accountClass === cls).reduce((t, a) => t + a.closingMinor, 0);
  const suspenseMinor = balances.accounts.find((a) => a.code === suspenseCode)?.closingMinor ?? 0;
  const arControlMinor = sumClass("trade_receivable");
  const apControlMinor = -sumClass("trade_payable");
  const blockers: Array<{ code: string; message: string; differenceMinor: number }> = [];
  if (suspenseMinor) blockers.push({ code: "SUSPENSE_NOT_ZERO", message: `Migration suspense holds ${suspenseMinor} paise; map those balances first.`, differenceMinor: suspenseMinor });
  if (ar.totalMinor !== arControlMinor) blockers.push({ code: "AR_NOT_TIED", message: `Open customer invoices total ${ar.totalMinor} paise; the receivables control is ${arControlMinor} paise.`, differenceMinor: arControlMinor - ar.totalMinor });
  if (ap.totalMinor !== apControlMinor) blockers.push({ code: "AP_NOT_TIED", message: `Open vendor bills total ${ap.totalMinor} paise; the payables control is ${apControlMinor} paise.`, differenceMinor: apControlMinor - ap.totalMinor });
  return { blockers, suspenseMinor, arOpenMinor: ar.totalMinor, arControlMinor, apOpenMinor: ap.totalMinor, apControlMinor, balances };
}
