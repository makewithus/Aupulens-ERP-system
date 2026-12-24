/**
 * Tally Prime / ERP 9 XML adapter (§65.4, MIG-04, D25). Streams the export through the SAX parser and stages one
 * record per master (group, ledger, stock group, stock item, godown, unit, voucher type) and per voucher, with
 * every ledger line (ALLLEDGERENTRIES.LIST, LEDGERENTRIES.LIST and the ACCOUNTINGALLOCATIONS.LIST inside
 * inventory entries), bill allocations and inventory entries (fixes M-01..M-03).
 *
 * Tally signs amounts negative for debit. Amounts are stored debit-positive in paise (`amountMinor`). A line's
 * side comes from ISDEEMEDPOSITIVE (Yes = debit) and the sign of AMOUNT is checked against it (SIGN_MISMATCH).
 * Masters are keyed by name (vouchers refer to them by name); vouchers by GUID, else REMOTEID, else file + order.
 * shortcut: the desktop bridge to Tally's XML server (port 9000) is deferred (D25); file export only.
 */
import mongoose from "mongoose";
import { parseMoney } from "@/lib/parse/money";
import { parseDate } from "@/lib/parse/date";
import { SaxParser } from "@/lib/parse/xmlSax";
import { MigrationStaging, type StagingIssue } from "@/models/admin/MigrationV2";
import type { AdapterContext, StageRecord } from "./staging";

export interface XNode {
  tag: string;
  attrs?: Record<string, string>;
  text?: string;
  children?: XNode[];
}

const RECORD_TYPES: Record<string, string> = {
  GROUP: "group",
  LEDGER: "ledger",
  STOCKGROUP: "stock_group",
  STOCKITEM: "stock_item",
  GODOWN: "godown",
  UNIT: "unit",
  VOUCHERTYPE: "voucher_type",
  VOUCHER: "voucher",
};

// Tally writes "&#4; Not Applicable" style control characters into some fields.
const clean = (s: string | undefined) => (s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").trim();
const kids = (n: XNode, tag: string) => (n.children ?? []).filter((c) => c.tag === tag);
const val = (n: XNode, tag: string) => clean(kids(n, tag)[0]?.text);
const yes = (n: XNode, tag: string) => val(n, tag).toLowerCase() === "yes";

function masterName(n: XNode): string {
  if (clean(n.attrs?.NAME)) return clean(n.attrs!.NAME);
  if (val(n, "NAME")) return val(n, "NAME");
  const list = kids(n, "LANGUAGENAME.LIST").flatMap((l) => kids(l, "NAME.LIST")).concat(kids(n, "NAME.LIST"));
  for (const l of list) {
    const first = val(l, "NAME");
    if (first) return first;
  }
  return "";
}

/** Tally amount text to debit-positive paise. Forex "-$100 @ ₹83/$ = -₹8300.00" keeps the base-currency part. */
function amountMinor(text: string, path: string, issues: StagingIssue[]): number {
  const base = text.includes("=") ? text.slice(text.lastIndexOf("=") + 1) : text;
  try {
    const parsed = parseMoney(base);
    if (!parsed) return 0;
    const minor = -Number(parsed.minor);
    if (!Number.isSafeInteger(minor)) throw new Error("amount too large");
    return minor === 0 ? 0 : minor;
  } catch (e) {
    issues.push({ code: "BAD_AMOUNT", message: e instanceof Error ? e.message : String(e), path });
    return 0;
  }
}

function quantity(text: string): { qty: string; unit: string } | null {
  const m = clean(text).match(/^(-?[\d,]*\.?\d+)\s*(.*)$/);
  return m ? { qty: m[1].replace(/,/g, ""), unit: m[2].trim() } : null;
}

const tallyDay = (text: string): string | null => {
  try {
    return text ? parseDate(text, "YYYYMMDD").toISOString().slice(0, 10) : null;
  } catch {
    return null;
  }
};

/** One entry with ISDEEMEDPOSITIVE + AMOUNT; the side comes from the flag, the sign is checked against it. */
function signedLine(n: XNode, path: string, issues: StagingIssue[]): number {
  const minor = amountMinor(val(n, "AMOUNT"), path, issues);
  const flag = val(n, "ISDEEMEDPOSITIVE").toLowerCase();
  if (flag !== "yes" && flag !== "no") return minor;
  const debit = flag === "yes";
  if (minor !== 0 && minor > 0 !== debit) {
    issues.push({ code: "SIGN_MISMATCH", message: `ISDEEMEDPOSITIVE ${debit ? "Yes" : "No"} but AMOUNT ${val(n, "AMOUNT")} is a ${minor > 0 ? "debit" : "credit"}.`, path });
  }
  return debit ? Math.abs(minor) : -Math.abs(minor);
}

function ledgerLine(n: XNode, path: string, issues: StagingIssue[]) {
  return {
    ledger: val(n, "LEDGERNAME"),
    amountMinor: signedLine(n, path, issues),
    bills: kids(n, "BILLALLOCATIONS.LIST")
      .filter((b) => val(b, "NAME") || val(b, "AMOUNT"))
      .map((b, i) => ({ name: val(b, "NAME"), billType: val(b, "BILLTYPE"), dueDate: val(b, "BILLCREDITPERIOD") || null, amountMinor: amountMinor(val(b, "AMOUNT"), `${path}/BILLALLOCATIONS.LIST[${i + 1}]`, issues) })),
  };
}

function voucherFields(n: XNode, issues: StagingIssue[]) {
  let date: string | null = null;
  try {
    date = parseDate(val(n, "DATE"), "YYYYMMDD").toISOString().slice(0, 10);
  } catch (e) {
    issues.push({ code: "BAD_DATE", message: e instanceof Error ? e.message : String(e), path: "DATE" });
  }
  const lines: ReturnType<typeof ledgerLine>[] = [];
  for (const tag of ["ALLLEDGERENTRIES.LIST", "LEDGERENTRIES.LIST"]) {
    kids(n, tag).forEach((l, i) => { if (val(l, "LEDGERNAME")) lines.push(ledgerLine(l, `${tag}[${i + 1}]`, issues)); });
  }
  const inventory = ["ALLINVENTORYENTRIES.LIST", "INVENTORYENTRIES.LIST"].flatMap((tag) =>
    kids(n, tag)
      .map((e, i) => ({ e, path: `${tag}[${i + 1}]` }))
      .filter(({ e }) => val(e, "STOCKITEMNAME"))
      .map(({ e, path }) => {
        kids(e, "ACCOUNTINGALLOCATIONS.LIST").forEach((a, j) => {
          if (val(a, "LEDGERNAME")) lines.push(ledgerLine(a, `${path}/ACCOUNTINGALLOCATIONS.LIST[${j + 1}]`, issues));
        });
        return {
          item: val(e, "STOCKITEMNAME"),
          actualQty: quantity(val(e, "ACTUALQTY")),
          billedQty: quantity(val(e, "BILLEDQTY")),
          rate: val(e, "RATE"),
          amountMinor: signedLine(e, path, issues),
          batches: kids(e, "BATCHALLOCATIONS.LIST").map((b) => ({ godown: val(b, "GODOWNNAME"), batch: val(b, "BATCHNAME"), qty: quantity(val(b, "ACTUALQTY")) })),
        };
      }),
  );
  const cancelled = yes(n, "ISCANCELLED");
  const optional = yes(n, "ISOPTIONAL");
  const total = lines.reduce((s, l) => s + l.amountMinor, 0);
  if (!cancelled && total !== 0) issues.push({ code: "VOUCHER_UNBALANCED", message: `Debits and credits differ by ${total} paise.` });
  return {
    date,
    voucherType: val(n, "VOUCHERTYPENAME") || clean(n.attrs?.VCHTYPE),
    number: val(n, "VOUCHERNUMBER"),
    party: val(n, "PARTYLEDGERNAME") || null,
    narration: val(n, "NARRATION") || null,
    reference: val(n, "REFERENCE") || null,
    guid: val(n, "GUID") || null,
    cancelled,
    optional,
    lines,
    inventory,
  };
}

/** Fields for one Tally record; issues are appended. */
export function tallyFields(entityType: string, n: XNode, issues: StagingIssue[]): Record<string, unknown> {
  if (entityType === "voucher") return voucherFields(n, issues);
  const base = { name: masterName(n), parent: val(n, "PARENT") || null, guid: val(n, "GUID") || null };
  if (!base.name) issues.push({ code: "NAME_MISSING", message: `A ${entityType} has no name.` });
  switch (entityType) {
    case "group":
      return { ...base, isRevenue: yes(n, "ISREVENUE"), isDeemedPositive: yes(n, "ISDEEMEDPOSITIVE") };
    case "ledger": {
      const gst = kids(n, "LEDGSTREGDETAILS.LIST")[0];
      const mailing = kids(n, "LEDMAILINGDETAILS.LIST")[0];
      return {
        ...base,
        openingMinor: amountMinor(val(n, "OPENINGBALANCE"), "OPENINGBALANCE", issues),
        gstin: val(n, "PARTYGSTIN") || (gst ? val(gst, "GSTIN") : "") || null,
        state: val(n, "LEDSTATENAME") || val(n, "STATENAME") || (mailing ? val(mailing, "STATE") : "") || null,
        billWise: yes(n, "ISBILLWISEON"),
        // Bill-wise opening details (open invoices/bills at the books' start), debit-positive like the opening.
        bills: kids(n, "BILLALLOCATIONS.LIST")
          .filter((b) => val(b, "NAME"))
          .map((b, i) => ({
            name: val(b, "NAME"),
            date: tallyDay(val(b, "BILLDATE")),
            dueDate: val(b, "BILLCREDITPERIOD") || null,
            amountMinor: amountMinor(val(b, "OPENINGBALANCE") || val(b, "AMOUNT"), `BILLALLOCATIONS.LIST[${i + 1}]`, issues),
          })),
      };
    }
    case "stock_item":
      return {
        ...base,
        baseUnit: val(n, "BASEUNITS") || null,
        openingQty: quantity(val(n, "OPENINGBALANCE")),
        openingValueMinor: amountMinor(val(n, "OPENINGVALUE"), "OPENINGVALUE", issues),
        openingRate: val(n, "OPENINGRATE") || null,
      };
    case "unit":
      return { ...base, formalName: val(n, "ORIGINALNAME") || null, decimals: Number(val(n, "DECIMALPLACES")) || 0, simple: val(n, "ISSIMPLEUNIT").toLowerCase() !== "no" };
    case "voucher_type":
      return { ...base, numbering: val(n, "NUMBERINGMETHOD") || null };
    default:
      return base;
  }
}

/** Drops whitespace-only text so raw is the same for any pretty-printing or encoding. */
function compact(n: XNode): XNode {
  const out: XNode = { tag: n.tag };
  if (n.attrs && Object.keys(n.attrs).length) out.attrs = n.attrs;
  const text = n.text?.trim();
  if (text) out.text = text;
  if (n.children?.length) out.children = n.children.map(compact);
  return out;
}

/** SourceAdapter: Tally XML text chunks to staging records, one record element at a time. */
export async function* tallyRecords(text: AsyncIterable<string>, ctx: AdapterContext): AsyncGenerator<StageRecord> {
  const ready: StageRecord[] = [];
  const counts: Record<string, number> = {};
  const stack: XNode[] = [];
  const parser = new SaxParser({
    open(name, attrs) {
      if (!stack.length && !RECORD_TYPES[name]) return;
      const node: XNode = { tag: name, attrs };
      if (stack.length) (stack[stack.length - 1].children ??= []).push(node);
      stack.push(node);
    },
    close() {
      if (!stack.length) return;
      const node = stack.pop()!;
      if (stack.length) return;
      const entityType = RECORD_TYPES[node.tag];
      const ordinal = (counts[node.tag] = (counts[node.tag] ?? 0) + 1);
      const issues: StagingIssue[] = [];
      const fields = tallyFields(entityType, node, issues);
      const id = entityType === "voucher" ? (fields.guid as string | null) || clean(node.attrs?.REMOTEID) : (fields.name as string);
      ready.push({
        entityType,
        sourceKey: id || `${ctx.sha256.slice(0, 16)}:${node.tag}:${ordinal}`,
        fields,
        raw: compact(node),
        lineage: { xpath: `//${node.tag}[${ordinal}]` },
        issues,
      });
    },
    text(t) {
      if (stack.length) {
        const top = stack[stack.length - 1];
        top.text = (top.text ?? "") + t;
      }
    },
  });
  for await (const chunk of text) {
    parser.write(chunk);
    yield* ready.splice(0);
  }
  parser.end();
  yield* ready.splice(0);
}

/** Tally's predefined voucher types that never post to ledgers (orders, stock notes, memos). Custom types inherit from their parent. */
const NON_POSTING_TYPES = [
  "Memorandum", "Reversing Journal", "Sales Order", "Purchase Order", "Job Work In Order", "Job Work Out Order", "Delivery Note", "Receipt Note",
  "Rejections In", "Rejections Out", "Material In", "Material Out", "Stock Journal", "Physical Stock", "Attendance",
];

/**
 * Trial balance of what is staged for a project: each ledger's opening balance plus its voucher lines, skipping
 * cancelled, optional and non-posting vouchers (as Tally's own TB does). Debit-positive paise by ledger name; zero rows dropped.
 */
export async function stagedTallyTrialBalance(
  tenantId: string,
  projectId: string | mongoose.Types.ObjectId,
  opts: { before?: string; model?: typeof MigrationStaging } = {},
): Promise<Map<string, number>> {
  const Staging = opts.model ?? MigrationStaging;
  const pid = new mongoose.Types.ObjectId(String(projectId));
  const types = await Staging.find({ tenantId, projectId: pid, entityType: "voucher_type" }).select("fields.name fields.parent").lean();
  const nonPosting = new Set(NON_POSTING_TYPES);
  for (let size = 0; size !== nonPosting.size; ) {
    size = nonPosting.size;
    for (const t of types) if (nonPosting.has(String(t.fields.parent))) nonPosting.add(String(t.fields.name));
  }
  const [openings, movements] = await Promise.all([
    Staging.aggregate<{ _id: string; minor: number }>([
      { $match: { tenantId, projectId: pid, entityType: "ledger" } },
      { $group: { _id: "$fields.name", minor: { $sum: "$fields.openingMinor" } } },
    ]),
    Staging.aggregate<{ _id: string; minor: number }>([
      // `before`: the TB at a cutover counts only vouchers dated before it (YYYY-MM-DD strings compare as dates).
      { $match: { tenantId, projectId: pid, entityType: "voucher", "fields.cancelled": false, "fields.optional": false, "fields.voucherType": { $nin: [...nonPosting] }, ...(opts.before ? { "fields.date": { $lt: opts.before } } : {}) } },
      { $unwind: "$fields.lines" },
      { $group: { _id: "$fields.lines.ledger", minor: { $sum: "$fields.lines.amountMinor" } } },
    ]),
  ]);
  const tb = new Map<string, number>();
  for (const r of [...openings, ...movements]) tb.set(r._id, (tb.get(r._id) ?? 0) + r.minor);
  for (const [k, v] of tb) if (v === 0) tb.delete(k);
  return tb;
}
