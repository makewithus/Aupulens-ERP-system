/**
 * ACC-07 (PRD §66.4 migration steps 1–2) + COA-04, DRY RUN ONLY: propose a §67 class for every account and
 * list duplicates, per tenant. Reads only; writes nothing. Applying a report (classes, merges) needs a person's
 * approval of the report, and new 6-digit codes wait for client decision D10, so neither exists here.
 *
 * Confidence (judgement call, owner to review; 0.9 is the §67.5 "highlight for a person" line):
 *   stored explicit class 1.0 · legacy type maps to one class 0.95 · type refined by the account name 0.9 ·
 *   parent of other accounts → group 0.9 · broad type default (no name rule) 0.7 · internal_group only 0.5 ·
 *   balance on the wrong side of the class's normal balance −0.2.
 * Actions: keep (stored class, no issue) · classify (no stored class, confidence ≥ 0.9) · merge (duplicate,
 * not the proposed survivor) · review (anything else).
 */
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { inferAccountClass } from "@/lib/accounting/classes/inferFromLegacy";
import { getAccountClass, isAccountClassId } from "@/lib/accounting/classes/registry";

export const REVIEW_THRESHOLD = 0.9;
/** "two AR, two AP, two capital" (ACC-07): more than one account of these classes is a likely duplicate. */
const SINGLE_CONTROL_CLASSES = ["trade_receivable", "trade_payable", "share_capital"];
/** Words dropped when comparing names, so "Sales Revenue" and "Sales" match. */
const NAME_NOISE = new Set(["account", "accounts", "a", "c", "ac", "revenue", "the", "and", "of"]);

export interface AccountInput {
  id: string;
  code?: string | null;
  name?: string | null;
  accountCode?: string | null;
  accountName?: string | null;
  account_type?: string | null;
  internal_group?: string | null;
  typeName?: string | null;
  typeSegment?: string | null;
  accountClass?: string | null;
  classSource?: string | null;
  parentId?: string | null;
  parentCode?: string | null;
  isActive?: boolean;
  createdAt?: Date | string | null;
}

export interface AccountUsage {
  postedLines: number;
  draftLines: number;
  /** Posted debits and credits, integer paise. */
  debitMinor: number;
  creditMinor: number;
}

export type ProposedAction = "keep" | "classify" | "merge" | "review";

export interface ClassificationRow {
  accountId: string;
  code: string | null;
  name: string | null;
  accountCode: string | null;
  accountName: string | null;
  legacyType: string | null;
  isActive: boolean;
  currentClass: string | null;
  currentClassSource: string | null;
  proposedClass: string | null;
  confidence: number;
  basis: string;
  action: ProposedAction;
  mergeInto: string | null;
  roles: string[];
  usage: AccountUsage & { hasHistory: boolean; netMinor: number };
  flags: string[];
}

export interface DuplicateGroup {
  kind: "code" | "name" | "similar_name" | "control_class";
  key: string;
  accountIds: string[];
  /** Proposed survivor: most posted lines, then a role target, then a legacy `code`, then the oldest. */
  survivorId: string;
}

export interface TenantClassificationReport {
  tenantId: string;
  mode: "dry-run";
  generatedAt: string;
  codes: "pending D10";
  summary: Record<ProposedAction, number> & { accounts: number; unclassifiable: number; duplicateGroups: number };
  accounts: ClassificationRow[];
  duplicates: DuplicateGroup[];
  /** Posted or draft lines whose account no longer exists (input for ACC-09). */
  orphanLines: { count: number; accountIds: string[] };
}

const EMPTY_USAGE: AccountUsage = { postedLines: 0, draftLines: 0, debitMinor: 0, creditMinor: 0 };
const round2 = (n: number) => Math.round(n * 100) / 100;
const label = (a: AccountInput) => a.name || a.accountName || null;

function propose(a: AccountInput, isParent: boolean): { cls: string | null; confidence: number; basis: string } {
  if (isParent) return { cls: "group", confidence: 0.9, basis: "parent of other accounts" };
  const name = label(a) ?? "";
  const inferred = inferAccountClass({ account_type: a.account_type, typeName: a.typeName, typeSegment: a.typeSegment, name });
  if (inferred) {
    const via = a.account_type ? `account_type ${a.account_type}` : `account type "${a.typeName ?? a.typeSegment}"`;
    if (inferred.source === "name") return { cls: inferred.accountClass, confidence: 0.9, basis: `${via}, refined by name` };
    if (inferred.broad) return { cls: inferred.accountClass, confidence: 0.7, basis: `${via} (broad default, no name rule)` };
    return { cls: inferred.accountClass, confidence: 0.95, basis: via };
  }
  if (a.internal_group) {
    const byGroup = inferAccountClass({ typeSegment: a.internal_group, name });
    if (byGroup) return { cls: byGroup.accountClass, confidence: 0.5, basis: `internal_group ${a.internal_group} only` };
  }
  return { cls: null, confidence: 0, basis: "no type, segment or group to infer from" };
}

function nameKey(name: string) {
  return name.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w && !NAME_NOISE.has(w)).join(" ");
}

/** Pure core: one tenant's accounts, their usage and role targets → the dry-run report. */
export function classifyAccounts(
  tenantId: string,
  accounts: AccountInput[],
  usageById: Map<string, AccountUsage>,
  roleTargets: Map<string, string[]>,
  orphanLines: { count: number; accountIds: string[] } = { count: 0, accountIds: [] },
  now = new Date(),
): TenantClassificationReport {
  const parentIds = new Set(accounts.map((a) => a.parentId).filter(Boolean) as string[]);
  const parentCodes = new Set(accounts.map((a) => a.parentCode).filter(Boolean) as string[]);

  const rows: ClassificationRow[] = accounts.map((a) => {
    const u = usageById.get(a.id) ?? EMPTY_USAGE;
    const isParent = parentIds.has(a.id) || Boolean(a.code && parentCodes.has(a.code)) || Boolean(a.accountCode && parentCodes.has(a.accountCode));
    const guess = propose(a, isParent);
    const flags: string[] = [];
    const current = a.accountClass && isAccountClassId(a.accountClass) ? a.accountClass : null;
    let proposedClass = guess.cls;
    let confidence = guess.confidence;
    let basis = guess.basis;

    if (current && a.classSource === "explicit") {
      proposedClass = current;
      confidence = 1;
      basis = "stored class, set explicitly";
      if (isParent && current !== "group") flags.push("parent of other accounts but classed as a posting class");
    } else if (current) {
      // ACC-02 stored an inferred class when the account was created; report how sure that guess is.
      if (guess.cls && guess.cls !== current) flags.push(`stored class ${current} differs from today's inference ${guess.cls}`);
      if (isParent && current !== "group") flags.push("parent of other accounts but classed as a posting class");
      if (!isParent) proposedClass = current;
      basis = `stored class (${a.classSource ?? "source unknown"}); ${guess.basis}`;
    }
    if (isParent && u.postedLines > 0) flags.push("parent account has posted lines");
    if (!proposedClass) flags.push("cannot infer a class: a person must choose");

    const netMinor = u.debitMinor - u.creditMinor;
    if (proposedClass && proposedClass !== "group" && netMinor !== 0) {
      const normal = getAccountClass(proposedClass)?.normalBalance;
      if ((normal === "DEBIT" && netMinor < 0) || (normal === "CREDIT" && netMinor > 0)) {
        flags.push(`posted balance is on the ${netMinor > 0 ? "debit" : "credit"} side, against the class's normal ${normal?.toLowerCase()} balance`);
        confidence -= 0.2;
      }
    }
    if (a.isActive === false) flags.push("inactive");

    return {
      accountId: a.id,
      code: a.code ?? null,
      name: a.name ?? null,
      accountCode: a.accountCode ?? null,
      accountName: a.accountName ?? null,
      legacyType: a.account_type ?? a.typeName ?? a.typeSegment ?? null,
      isActive: a.isActive !== false,
      currentClass: current,
      currentClassSource: current ? a.classSource ?? null : null,
      proposedClass,
      confidence: round2(Math.max(0, confidence)),
      basis,
      action: "review",
      mergeInto: null,
      roles: roleTargets.get(a.id) ?? [],
      usage: { ...u, hasHistory: u.postedLines + u.draftLines > 0, netMinor },
      flags,
    };
  });

  const byId = new Map(rows.map((r) => [r.accountId, r]));
  const created = new Map(accounts.map((a) => [a.id, a.createdAt ? new Date(a.createdAt).getTime() : Infinity]));
  const survivor = (ids: string[]) =>
    [...ids].sort((x, y) => {
      const a = byId.get(x)!, b = byId.get(y)!;
      return b.usage.postedLines - a.usage.postedLines
        || Number(b.roles.length > 0) - Number(a.roles.length > 0)
        || Number(Boolean(b.code)) - Number(Boolean(a.code))
        || created.get(x)! - created.get(y)!
        || x.localeCompare(y);
    })[0];

  const groups = new Map<string, DuplicateGroup>();
  const add = (kind: DuplicateGroup["kind"], key: string, id: string) => {
    const k = `${kind}:${key}`;
    const g = groups.get(k) ?? { kind, key, accountIds: [], survivorId: "" };
    if (!g.accountIds.includes(id)) g.accountIds.push(id);
    groups.set(k, g);
  };
  for (const r of rows) {
    for (const code of new Set([r.code, r.accountCode].map((c) => c?.trim()).filter(Boolean) as string[])) add("code", code, r.accountId);
    for (const n of new Set([r.name, r.accountName].map((x) => x?.trim().toLowerCase()).filter(Boolean) as string[])) add("name", n, r.accountId);
    if (r.proposedClass && r.proposedClass !== "group") {
      const key = nameKey(r.name || r.accountName || "");
      if (key) add("similar_name", `${r.proposedClass}:${key}`, r.accountId);
      if (SINGLE_CONTROL_CLASSES.includes(r.proposedClass)) add("control_class", r.proposedClass, r.accountId);
    }
  }
  const duplicates = [...groups.values()].filter((g) => g.accountIds.length > 1);
  for (const g of duplicates) g.survivorId = survivor(g.accountIds);
  // A similar_name group that only repeats an exact-name group adds nothing.
  const nameSets = new Set(duplicates.filter((g) => g.kind === "name").map((g) => [...g.accountIds].sort().join()));
  const shown = duplicates.filter((g) => g.kind !== "similar_name" || !nameSets.has([...g.accountIds].sort().join()));

  // control_class last, so an account already merged by name is not also sent to review for its class
  for (const g of [...shown].sort((a, b) => Number(a.kind === "control_class") - Number(b.kind === "control_class"))) {
    for (const id of g.accountIds) {
      if (id === g.survivorId) continue;
      const r = byId.get(id)!;
      const survivorClass = byId.get(g.survivorId)!.proposedClass;
      if (g.kind === "code") {
        r.flags.push(`shares code ${g.key} with another account (code/accountCode): renumber or merge, decided with D10`);
      } else if (g.kind === "control_class") {
        if (r.mergeInto === g.survivorId) continue;
        // Sharing a class is not proof of sameness (Dividends Paid vs Share Capital): a person decides, never an automatic merge.
        r.flags.push(`another ${g.key} account exists (${g.survivorId}): a person decides whether this is a duplicate or needs another class`);
      } else if (r.proposedClass !== survivorClass) {
        r.flags.push(`same name as ${g.survivorId} but a different class (${r.proposedClass} vs ${survivorClass}): a person decides`);
      } else if (!r.mergeInto) {
        r.mergeInto = g.survivorId;
        r.flags.push(`duplicate (${g.kind.replace("_", " ")} ${g.key}): proposed merge into ${g.survivorId}`);
      }
    }
  }

  for (const r of rows) {
    const blocking = r.flags.some((f) => !f.startsWith("duplicate") && f !== "inactive");
    if (r.mergeInto) r.action = "merge";
    else if (!r.proposedClass || blocking || r.confidence < REVIEW_THRESHOLD) r.action = "review";
    else r.action = r.currentClass ? "keep" : "classify";
  }

  const count = (a: ProposedAction) => rows.filter((r) => r.action === a).length;
  return {
    tenantId,
    mode: "dry-run",
    generatedAt: now.toISOString(),
    codes: "pending D10",
    summary: {
      accounts: rows.length,
      keep: count("keep"),
      classify: count("classify"),
      merge: count("merge"),
      review: count("review"),
      unclassifiable: rows.filter((r) => !r.proposedClass).length,
      duplicateGroups: shown.length,
    },
    accounts: rows,
    duplicates: shown,
    orphanLines,
  };
}

/** Loads one tenant's accounts, types, role targets and journal usage, and returns the dry-run report. Reads only. */
export async function buildClassificationReport(tenantId: string, now = new Date()): Promise<TenantClassificationReport> {
  const [accounts, types, roles] = [
    await Account.find({ tenantId }).lean<any[]>(),
    await AccountType.find({ tenantId }).select("name segment").lean<any[]>(),
    await AccountRole.find({ tenantId }).lean<any[]>(),
  ];
  const typeById = new Map(types.map((t) => [String(t._id), t]));
  const usage = await JournalEntry.aggregate([
    { $match: { tenantId } },
    { $unwind: "$lineIds" },
    {
      $group: {
        _id: { account: "$lineIds.accountId", posted: { $eq: ["$status", DOCUMENT_STATUS.POSTED] } },
        lines: { $sum: 1 },
        debitMinor: { $sum: { $round: [{ $multiply: [{ $ifNull: ["$lineIds.debit", 0] }, 100] }, 0] } },
        creditMinor: { $sum: { $round: [{ $multiply: [{ $ifNull: ["$lineIds.credit", 0] }, 100] }, 0] } },
      },
    },
  ]);
  const ids = new Set(accounts.map((a) => String(a._id)));
  const usageById = new Map<string, AccountUsage>();
  const orphans = new Set<string>();
  let orphanCount = 0;
  for (const u of usage) {
    const id = String(u._id.account);
    if (!ids.has(id)) {
      orphanCount += u.lines;
      orphans.add(id);
      continue;
    }
    const cur = usageById.get(id) ?? { ...EMPTY_USAGE };
    if (u._id.posted) {
      cur.postedLines += u.lines;
      cur.debitMinor += u.debitMinor;
      cur.creditMinor += u.creditMinor;
    } else cur.draftLines += u.lines;
    usageById.set(id, cur);
  }
  const roleTargets = new Map<string, string[]>();
  for (const r of roles) roleTargets.set(String(r.accountId), [...(roleTargets.get(String(r.accountId)) ?? []), r.role]);

  const inputs: AccountInput[] = accounts.map((a) => {
    const t = a.accountType ? typeById.get(String(a.accountType)) : undefined;
    return {
      id: String(a._id), code: a.code, name: a.name, accountCode: a.accountCode, accountName: a.accountName,
      account_type: a.account_type, internal_group: a.internal_group, typeName: t?.name, typeSegment: t?.segment,
      accountClass: a.accountClass, classSource: a.classSource,
      parentId: a.parentId ? String(a.parentId) : null, parentCode: a.parentCode,
      isActive: a.isActive, createdAt: a.createdAt,
    };
  });
  return classifyAccounts(tenantId, inputs, usageById, roleTargets, { count: orphanCount, accountIds: [...orphans].sort() }, now);
}
