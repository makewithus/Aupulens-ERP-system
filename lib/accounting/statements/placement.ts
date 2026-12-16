/**
 * ACC-12: where each account sits on the statements, from the class registry only (PRD §67.2b).
 * Accounts not yet classified (ACC-07 --apply pending) are placed by the same legacy inference the
 * classifier proposes, and reported; an account with nothing to infer from is unmapped (owner D14, 2026-12-09).
 */
import Account from "@/models/finance/Account";
import AccountType from "@/models/finance/AccountType";
import { propose } from "@/lib/accounting/classifyAccounts";
import {
  ACCOUNT_CLASS_IDS,
  getAccountClass,
  isAccountClassId,
  resolvePlLayer,
  type AccountClassId,
  type AccountElement,
  type CashFlowSection,
  type PlLayer,
} from "@/lib/accounting/classes/registry";

export type Placement = {
  accountId: string;
  code: string;
  name: string;
  classId: AccountClassId | null;
  /** How the class was found: stored on the account, inferred from its legacy type, or not at all. */
  classBasis: "stored" | "inferred" | "unmapped";
  inferenceNote?: string;
  subtype?: string | null;
  plLayer?: PlLayer | null;
  element: AccountElement | null;
  /** Schedule III Division II placement parsed from the registry path. */
  group: string | null;
  line: string | null;
  subLine: string | null;
  cashFlow: CashFlowSection;
};

/** "Investments (current or non-current by term)" → "Investments"; "(net)" is part of the line name. */
export function lineName(segment: string): string {
  return segment.replace(/\s*\((?!net\))[^)]*\)\s*$/, "").trim();
}

/** Parse a registry IN_DIV2 path. BS paths: element group dropped ("Equity"), then [group, line, subLine] or [line]. */
export function parseStatementPath(path: string): { statement: "BS" | "P&L" | null; group: string | null; line: string | null; subLine: string | null } {
  const segs = path.split(" › ").map(lineName);
  const statement = segs[0] === "BS" || segs[0] === "P&L" ? segs[0] : null;
  if (!statement) return { statement: null, group: null, line: null, subLine: null };
  const rest = segs.slice(1);
  if (statement === "P&L") return { statement, group: null, line: rest[0] ?? null, subLine: null };
  // Equity has no current/non-current groups: "Equity › Other equity › Retained earnings" is line › sub-line.
  if (rest[0] === "Equity") return { statement, group: null, line: rest[1] ?? null, subLine: rest[2] ?? null };
  if (rest.length >= 2) return { statement, group: rest[0], line: rest[1], subLine: rest[2] ?? null };
  return { statement, group: null, line: rest[0] ?? null, subLine: null };
}

/** The last segment of a class's own registry path ("Retained earnings", "Other equity", "Tax expense"). */
export function classLineLabel(classId: AccountClassId): string {
  const segs = getAccountClass(classId).statementLines.IN_DIV2.split(" › ");
  return lineName(segs[segs.length - 1]);
}

export function placeClass(
  classId: AccountClassId,
  subtype?: string | null,
): Pick<Placement, "element" | "group" | "line" | "subLine" | "cashFlow" | "plLayer" | "subtype"> {
  const def = getAccountClass(classId);
  // A contra class nets into the line of the class it reduces (accumulated depreciation → PPE).
  const lineDef = def.contraOf ? getAccountClass(def.contraOf) : def;
  const { group, line, subLine } = parseStatementPath(lineDef.statementLines.IN_DIV2);
  return {
    element: def.element,
    group,
    line,
    subLine,
    cashFlow: def.cashFlow,
    plLayer: resolvePlLayer(classId, subtype) ?? null,
    subtype: subtype ?? null,
  };
}

/** Registry order of statement lines, so rows follow the chart (§67.2b) and output is deterministic. */
export const LINE_ORDER: ReadonlyMap<string, number> = (() => {
  const order = new Map<string, number>();
  for (const id of ACCOUNT_CLASS_IDS) {
    if (id === "group" || id === "suspense") continue;
    const p = placeClass(id);
    for (const key of [p.line, p.subLine]) if (key && !order.has(key)) order.set(key, order.size);
  }
  return order;
})();

export const UNMAPPED: Omit<Placement, "accountId" | "code" | "name"> = {
  classId: null,
  classBasis: "unmapped",
  element: null,
  group: null,
  line: null,
  subLine: null,
  cashFlow: "NONE",
};

export async function loadPlacements(tenantId: string): Promise<Map<string, Placement>> {
  const [accounts, types] = await Promise.all([
    Account.find({ tenantId }, "code accountCode name accountName account_type type internal_group accountType accountClass subtype plLayer").lean<Array<Record<string, any>>>(),
    AccountType.find({ tenantId }).select("name segment").lean<Array<Record<string, any>>>(),
  ]);
  const typeById = new Map(types.map((t) => [String(t._id), t]));
  const out = new Map<string, Placement>();
  for (const a of accounts) {
    const id = String(a._id);
    const head = { accountId: id, code: String(a.accountCode || a.code || ""), name: String(a.accountName || a.name || "Unnamed account") };
    if (isAccountClassId(a.accountClass) && a.accountClass !== "group") {
      const placed = placeClass(a.accountClass, typeof a.subtype === "string" ? a.subtype : null);
      out.set(id, {
        ...head,
        classId: a.accountClass,
        classBasis: "stored",
        ...placed,
        ...(a.plLayer ? { plLayer: a.plLayer } : {}),
      });
      continue;
    }
    const t = a.accountType ? typeById.get(String(a.accountType)) : undefined;
    const guess = a.accountClass === "group" ? null : propose(
      { id, code: a.code, name: a.name, accountCode: a.accountCode, accountName: a.accountName, account_type: a.account_type, type: a.type, internal_group: a.internal_group, typeName: t?.name, typeSegment: t?.segment },
      false,
    );
    if (guess?.cls && isAccountClassId(guess.cls) && guess.cls !== "group") {
      out.set(id, { ...head, classId: guess.cls, classBasis: "inferred", inferenceNote: guess.basis, ...placeClass(guess.cls) });
    } else {
      out.set(id, { ...head, ...UNMAPPED });
    }
  }
  return out;
}
