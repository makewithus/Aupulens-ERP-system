/**
 * ACC-07 (PRD §66.4 migration steps 1–2, Finance Tech Guide M1) + COA-04, DRY RUN ONLY:
 * propose a §67 class and target 6-digit code for every account, merge old accounts onto the §67 starting chart
 * (`packs/in/coa/`), map payroll accounts by name, allocate next free +10 codes in each block for unmerged
 * classified accounts, and route unclassifiable accounts to Suspense 999910 with a controller alert.
 *
 * Reads only; writes nothing. The owner approved applying it (Q-A..Q-F, 2026-12-09): `applyClassification.ts`.
 *
 * Confidence (0.9 is the §67.5 "highlight for a person" threshold):
 *   stored explicit class 1.0 · legacy type maps to one class 0.95 · type refined by name 0.9 ·
 *   parent of other accounts → group 0.9 · broad type default 0.7 · internal_group only 0.5 ·
 *   balance on the wrong side of the class's normal balance −0.2.
 * Broad defaults (< 0.9) and unclassifiable accounts stay in "review".
 */
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import AccountRole from "@/models/finance/AccountRole";
import JournalEntry from "@/models/finance/JournalEntry";
import { DOCUMENT_STATUS } from "@/lib/constants/statuses";
import { inferAccountClass } from "@/lib/accounting/classes/inferFromLegacy";
import { PAYROLL_NAME_MAP, SEEDER_ALIASES, SUSPENSE_CODE } from "@/lib/accounting/classes/m1Targets";
import { getAccountClass, isAccountClassId, type AccountClassId } from "@/lib/accounting/classes/registry";
import { inStartingChart, type ChartRow } from "@/lib/accounting/startingChart";

export { SUSPENSE_CODE };
export const REVIEW_THRESHOLD = 0.9;
/** "two AR, two AP, two capital" (ACC-07): more than one account of these classes is a likely duplicate. */
const SINGLE_CONTROL_CLASSES = ["trade_receivable", "trade_payable", "share_capital"];
/** Words dropped when comparing names cleanly ("Sales Revenue" ↔ "Sales"). */
const NAME_NOISE = new Set(["account", "accounts", "a", "c", "ac", "revenue", "the", "and", "of"]);

export interface AccountInput {
  id: string;
  code?: string | null;
  name?: string | null;
  accountCode?: string | null;
  accountName?: string | null;
  account_type?: string | null;
  type?: string | null;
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

export interface MergeTarget {
  kind: "starting_chart" | "existing_account";
  code: string;
  name: string;
  accountId: string | null;
  via: "exact_name" | "normalized_name" | "seeder_alias" | "payroll_name_map";
}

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
  proposedCode: string | null;
  confidence: number;
  basis: string;
  action: ProposedAction;
  mergeInto: string | null;
  mergeTarget: MergeTarget | null;
  roles: string[];
  usage: AccountUsage & { hasHistory: boolean; netMinor: number };
  flags: string[];
}

export interface DuplicateGroup {
  kind: "code" | "name" | "similar_name" | "control_class";
  key: string;
  accountIds: string[];
  /** Proposed survivor among legacy rows: postedLines → draftLines → role target → genuine non-SYS code → active → oldest. */
  survivorId: string;
}

export interface AccountIdMapPreviewRow {
  oldAccountId: string;
  oldCode: string | null;
  oldName: string | null;
  action: ProposedAction;
  targetCode: string;
  targetName: string;
  targetAccountId: string | null;
  via: string;
}

export interface TenantClassificationReport {
  tenantId: string;
  mode: "dry-run";
  generatedAt: string;
  codes: "m1-dry-run";
  summary: Record<ProposedAction, number> & { accounts: number; unclassifiable: number; duplicateGroups: number; suspenseRouted: number };
  accounts: ClassificationRow[];
  duplicates: DuplicateGroup[];
  accountIdMapPreview: AccountIdMapPreviewRow[];
  /** Posted or draft lines whose account no longer exists (input for ACC-09). */
  orphanLines: { count: number; accountIds: string[] };
}

export interface ClassifyOptions {
  now?: Date;
  targetChart?: ChartRow[];
  /** ACC-07 apply: accounts an earlier apply retired (merged or sent to Suspense) are left out. */
  excludeIds?: string[];
}

const EMPTY_USAGE: AccountUsage = { postedLines: 0, draftLines: 0, debitMinor: 0, creditMinor: 0 };
const round2 = (n: number) => Math.round(n * 100) / 100;
const label = (a: AccountInput) => a.name || a.accountName || null;
const isGenuineCode = (c?: string | null) => Boolean(c && !/^SYS-/i.test(c));
/** Flags that only inform; any other flag sends the account to a person. */
const isBlocking = (f: string, cls: string | null) =>
  !f.startsWith("duplicate") && f !== "inactive" && !f.startsWith("reclassified:") &&
  !(cls === "group" && f === "parent of other accounts but classed as a posting class");

export function propose(a: AccountInput, isParent: boolean): { cls: string | null; confidence: number; basis: string } {
  if (isParent) return { cls: "group", confidence: 0.9, basis: "parent of other accounts (retire in M1)" };
  const name = label(a) ?? "";
  const inferred = inferAccountClass({ account_type: a.account_type, type: a.type, typeName: a.typeName, typeSegment: a.typeSegment, name });
  if (inferred) {
    const via = a.account_type ? `account_type ${a.account_type}` : a.type ? `type "${a.type}"` : `account type "${a.typeName ?? a.typeSegment}"`;
    if (inferred.source === "name") return { cls: inferred.accountClass, confidence: 0.9, basis: `${via}, refined by name` };
    // Owner Q-A (2026-12-09): broad type defaults are accepted as confident.
    if (inferred.broad) return { cls: inferred.accountClass, confidence: 0.9, basis: `${via} (broad default, accepted per owner Q-A)` };
    return { cls: inferred.accountClass, confidence: 0.95, basis: via };
  }
  if (a.internal_group) {
    const byGroup = inferAccountClass({ typeSegment: a.internal_group, name });
    if (byGroup) return { cls: byGroup.accountClass, confidence: 0.5, basis: `internal_group ${a.internal_group} only` };
  }
  return { cls: null, confidence: 0, basis: "no type, segment or group to infer from" };
}

export function phraseKey(name: string) {
  return name
    .toLowerCase()
    .replace(/(?:'s|s')\b/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function nameKey(name: string) {
  return phraseKey(name)
    .split(" ")
    .filter((w) => w && !NAME_NOISE.has(w))
    .join(" ");
}

/** Pure core: one tenant's accounts, their usage, role targets and §67 target chart → M1 dry-run report. */
export function classifyAccounts(
  tenantId: string,
  accounts: AccountInput[],
  usageById: Map<string, AccountUsage>,
  roleTargets: Map<string, string[]>,
  orphanLines: { count: number; accountIds: string[] } = { count: 0, accountIds: [] },
  optsOrNow: ClassifyOptions | Date = new Date(),
): TenantClassificationReport {
  const opts: ClassifyOptions = optsOrNow instanceof Date ? { now: optsOrNow } : optsOrNow;
  const now = opts.now ?? new Date();
  const targetChart = opts.targetChart ?? inStartingChart();
  const targetByCode = new Map(targetChart.map((t) => [t.code, t]));
  const existingByCode = new Map(accounts.filter((a) => isGenuineCode(a.code)).map((a) => [String(a.code).trim(), a]));

  const parentIds = new Set(accounts.map((a) => a.parentId).filter(Boolean) as string[]);
  const parentCodes = new Set(accounts.map((a) => a.parentCode).filter(Boolean) as string[]);

  const rows: ClassificationRow[] = accounts.map((a) => {
    const u = usageById.get(a.id) ?? EMPTY_USAGE;
    const roles = roleTargets.get(a.id) ?? [];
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
      // Owner Q-C: a class that was only inferred gives way to today's confident inference (dividend, drawings, opening difference...).
      const adopt = !isParent && guess.cls && guess.cls !== current && guess.confidence >= REVIEW_THRESHOLD;
      if (adopt) flags.push(`reclassified: stored ${current} (${a.classSource ?? "source unknown"}) becomes ${guess.cls}`);
      else if (!isParent && guess.cls && guess.cls !== current) flags.push(`stored class ${current} differs from today's inference ${guess.cls}`);
      if (isParent && current !== "group") flags.push("parent of other accounts but classed as a posting class");
      if (!isParent && !adopt) proposedClass = current;
      basis = adopt ? guess.basis : `stored class (${a.classSource ?? "source unknown"}); ${guess.basis}`;
    }
    // Owner Q-C: "Investments" under equity may be an asset; a person checks.
    if (proposedClass === "share_capital" && /invest/i.test(label(a) ?? "")) flags.push("named like an investment but classed as equity: a person checks asset or equity");
    if (isParent && u.postedLines > 0) flags.push("parent account has posted lines");
    if (isParent && u.draftLines > 0) flags.push("parent account has draft lines");
    if (isParent && roles.length > 0) flags.push("parent account is a role target");
    if (!proposedClass) flags.push(`unclassifiable: route to Suspense ${SUSPENSE_CODE} with controller alert (no guessing)`);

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
      legacyType: a.account_type ?? a.type ?? a.typeName ?? a.typeSegment ?? null,
      isActive: a.isActive !== false,
      currentClass: current,
      currentClassSource: current ? a.classSource ?? null : null,
      proposedClass,
      proposedCode: null,
      confidence: round2(Math.max(0, confidence)),
      basis,
      action: "review",
      mergeInto: null,
      mergeTarget: null,
      roles,
      usage: { ...u, hasHistory: u.postedLines + u.draftLines > 0, netMinor },
      flags,
    };
  });

  // Track already-used 6-digit codes so +10 allocations never collide with packs or seeded accounts.
  const usedCodes = new Set<string>(targetChart.map((t) => t.code));
  for (const r of rows) {
    if (r.code && /^\d{6}$/.test(r.code.trim())) usedCodes.add(r.code.trim());
  }

  const findChartMergeTarget = (r: ClassificationRow): MergeTarget | null => {
    const rawName = (r.name || r.accountName || "").trim();
    const cls = r.proposedClass;
    if (!rawName || !cls || cls === "group" || !isAccountClassId(cls)) return null;

    const toTarget = (t: ChartRow, via: MergeTarget["via"]): MergeTarget => {
      const existing = existingByCode.get(t.code);
      return {
        kind: existing ? "existing_account" : "starting_chart",
        code: t.code,
        name: t.name,
        accountId: existing?.id ?? null,
        via,
      };
    };

    const pickTargetRow = (codes: string[]) => {
      const hits = codes.map((c) => targetByCode.get(c)).filter(Boolean) as ChartRow[];
      return hits.find((h) => !h.inactive) ?? hits[0];
    };

    // 1. M1 explicit payroll name mapping (710110 / 710210 / 710310 / 212110 / 211410)
    for (const rule of PAYROLL_NAME_MAP) {
      if (rule.classId === cls && rule.pattern.test(rawName)) {
        const hit = pickTargetRow(rule.codes);
        if (hit) return toTarget(hit, "payroll_name_map");
      }
    }

    // 2. Exact name match (case-insensitive) within the same class
    const lower = rawName.toLowerCase();
    const exact = targetChart.find((t) => t.accountClass === cls && t.name.trim().toLowerCase() === lower);
    if (exact) return toTarget(exact, "exact_name");

    // 3. Normalised name match within the same class (noise words & 's stripped)
    const key = nameKey(rawName);
    if (key) {
      const norm = targetChart.find((t) => t.accountClass === cls && nameKey(t.name) === key);
      if (norm) return toTarget(norm, "normalized_name");
    }

    // 4. Known legacy seeder aliases -> §67.8 chart (check full normalized phrase before noise-stripped key)
    const aliases = SEEDER_ALIASES[phraseKey(rawName)] ?? SEEDER_ALIASES[key];
    if (aliases) {
      for (const a of aliases) {
        if (a.classId !== cls) continue;
        const hit = pickTargetRow(a.codes);
        if (hit) return toTarget(hit, "seeder_alias");
      }
    }

    return null;
  };

  const nextFreeCodeInBlock = (cls: AccountClassId): string | null => {
    const block = getAccountClass(cls)?.codeBlocks[0];
    if (!block) return null;
    const baseNum = Number(block) * 10000;
    // Anchor unmerged custom accounts right after existing non-tail §67 chart rows of the same class.
    let anchor = 110;
    for (const t of targetChart) {
      if (t.accountClass !== cls || !t.code.startsWith(block)) continue;
      const offset = Number(t.code) - baseNum;
      if (Number.isFinite(offset) && offset >= 110 && offset < 9900) {
        anchor = Math.max(anchor, Math.floor(offset / 10) * 10 + 10);
      }
    }
    for (let offset = anchor; offset <= 9990; offset += 10) {
      const candidate = String(baseNum + offset);
      if (!usedCodes.has(candidate)) {
        usedCodes.add(candidate);
        return candidate;
      }
    }
    for (let offset = 110; offset < anchor; offset += 10) {
      const candidate = String(baseNum + offset);
      if (!usedCodes.has(candidate)) {
        usedCodes.add(candidate);
        return candidate;
      }
    }
    return null;
  };

  const byId = new Map(rows.map((r) => [r.accountId, r]));
  const created = new Map(accounts.map((a) => [a.id, a.createdAt ? new Date(a.createdAt).getTime() : Infinity]));
  const survivor = (ids: string[]) =>
    [...ids].sort((x, y) => {
      const a = byId.get(x)!, b = byId.get(y)!;
      const onTarget = (r: ClassificationRow) => Number(Boolean(r.code && targetByCode.get(r.code.trim())?.accountClass === r.proposedClass));
      return onTarget(b) - onTarget(a)
        || b.usage.postedLines - a.usage.postedLines
        || b.usage.draftLines - a.usage.draftLines
        || Number(b.roles.length > 0) - Number(a.roles.length > 0)
        || Number(isGenuineCode(b.code)) - Number(isGenuineCode(a.code))
        || Number(b.isActive) - Number(a.isActive)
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
    for (const code of new Set([r.code, r.accountCode].map((c) => c?.trim()).filter((c) => isGenuineCode(c)) as string[])) add("code", code, r.accountId);
    for (const n of new Set([r.name, r.accountName].map((x) => x?.trim().toLowerCase()).filter(Boolean) as string[])) add("name", n, r.accountId);
    if (r.proposedClass && r.proposedClass !== "group") {
      const key = nameKey(r.name || r.accountName || "");
      if (key) add("similar_name", `${r.proposedClass}:${key}`, r.accountId);
      if (SINGLE_CONTROL_CLASSES.includes(r.proposedClass)) add("control_class", r.proposedClass, r.accountId);
    }
  }
  const duplicates = [...groups.values()].filter((g) => g.accountIds.length > 1);
  for (const g of duplicates) g.survivorId = survivor(g.accountIds);
  const nameSets = new Set(duplicates.filter((g) => g.kind === "name").map((g) => [...g.accountIds].sort().join()));
  const shown = duplicates.filter((g) => g.kind !== "similar_name" || !nameSets.has([...g.accountIds].sort().join()));

  for (const g of [...shown].sort((a, b) => Number(a.kind === "control_class") - Number(b.kind === "control_class"))) {
    for (const id of g.accountIds) {
      if (id === g.survivorId) continue;
      const r = byId.get(id)!;
      const survivorClass = byId.get(g.survivorId)!.proposedClass;
      if (g.kind === "code") {
        r.flags.push(`shares code ${g.key} with another account (code/accountCode): renumber or merge under M1`);
      } else if (g.kind === "control_class") {
        if (r.mergeInto === g.survivorId) continue;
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
    const trimmedCode = r.code?.trim();
    const seededMatch = trimmedCode ? targetByCode.get(trimmedCode) : undefined;
    const isAlreadySeededTarget = Boolean(seededMatch && seededMatch.accountClass === r.proposedClass);

    if (!r.proposedClass) {
      r.proposedCode = SUSPENSE_CODE;
      r.action = "review";
      continue;
    }

    if (r.proposedClass === "group") {
      r.proposedCode = null;
      const blocking = r.flags.some((f) => isBlocking(f, r.proposedClass));
      r.action = blocking || r.confidence < REVIEW_THRESHOLD ? "review" : r.currentClass === "group" ? "keep" : "classify";
      continue;
    }

    if (isAlreadySeededTarget) {
      r.proposedCode = seededMatch!.code;
      r.mergeInto = null;
      r.mergeTarget = null;
    } else {
      const m1Target = findChartMergeTarget(r);
      if (m1Target) {
        r.mergeTarget = m1Target;
        r.proposedCode = m1Target.code;
        if (m1Target.accountId && m1Target.accountId !== r.accountId) r.mergeInto = m1Target.accountId;
      } else {
        r.proposedCode = isGenuineCode(trimmedCode) && /^\d{6}$/.test(trimmedCode!)
          ? trimmedCode!
          : nextFreeCodeInBlock(r.proposedClass as AccountClassId);
      }
    }

    const blocking = r.flags.some((f) => isBlocking(f, r.proposedClass));
    if (blocking || r.confidence < REVIEW_THRESHOLD) {
      r.action = "review";
    } else if (r.mergeTarget || r.mergeInto) {
      r.action = "merge";
    } else if (isAlreadySeededTarget && r.currentClass === r.proposedClass) {
      r.action = "keep";
    } else {
      r.action = r.currentClass === r.proposedClass && isGenuineCode(trimmedCode) && /^\d{6}$/.test(trimmedCode!) ? "keep" : "classify";
    }
  }

  const accountIdMapPreview: AccountIdMapPreviewRow[] = rows
    .filter((r) => r.mergeTarget || !r.proposedClass)
    .map((r) => {
      if (!r.proposedClass) {
        const suspenseAcc = existingByCode.get(SUSPENSE_CODE);
        return {
          oldAccountId: r.accountId,
          oldCode: r.code ?? r.accountCode,
          oldName: r.name ?? r.accountName,
          action: r.action,
          targetCode: SUSPENSE_CODE,
          targetName: "Suspense",
          targetAccountId: suspenseAcc?.id ?? null,
          via: "unclassifiable_suspense",
        };
      }
      return {
        oldAccountId: r.accountId,
        oldCode: r.code ?? r.accountCode,
        oldName: r.name ?? r.accountName,
        action: r.action,
        targetCode: r.mergeTarget!.code,
        targetName: r.mergeTarget!.name,
        targetAccountId: r.mergeTarget!.accountId,
        via: r.mergeTarget!.via,
      };
    });

  const count = (a: ProposedAction) => rows.filter((r) => r.action === a).length;
  return {
    tenantId,
    mode: "dry-run",
    generatedAt: now.toISOString(),
    codes: "m1-dry-run",
    summary: {
      accounts: rows.length,
      keep: count("keep"),
      classify: count("classify"),
      merge: count("merge"),
      review: count("review"),
      unclassifiable: rows.filter((r) => !r.proposedClass).length,
      duplicateGroups: shown.length,
      suspenseRouted: rows.filter((r) => !r.proposedClass).length,
    },
    accounts: rows,
    duplicates: shown,
    accountIdMapPreview,
    orphanLines,
  };
}

/** Loads one tenant's accounts, types, role targets and journal usage, and returns the M1 dry-run report. Reads only. */
export async function buildClassificationReport(
  tenantId: string,
  nowOrOpts: Date | ClassifyOptions = new Date(),
): Promise<TenantClassificationReport> {
  const opts: ClassifyOptions = nowOrOpts instanceof Date ? { now: nowOrOpts } : nowOrOpts;
  const [accounts, types, roles] = [
    await Account.find({ tenantId, ...(opts.excludeIds?.length ? { _id: { $nin: opts.excludeIds } } : {}) }).lean<any[]>(),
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
      account_type: a.account_type, type: a.type, internal_group: a.internal_group, typeName: t?.name, typeSegment: t?.segment,
      accountClass: a.accountClass, classSource: a.classSource,
      parentId: a.parentId ? String(a.parentId) : null, parentCode: a.parentCode,
      isActive: a.isActive, createdAt: a.createdAt,
    };
  });
  return classifyAccounts(tenantId, inputs, usageById, roleTargets, { count: orphanCount, accountIds: [...orphans].sort() }, opts);
}
