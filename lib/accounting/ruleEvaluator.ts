/**
 * LED-04 (FTG pp. 36, 38, 40): pure, sandboxed declarative posting-rule evaluator.
 * Zero database/model imports, zero eval/Function, zero prototype-chain access.
 */
import type { PostingRuleAccountRef, PostingRuleLineSpec } from "@/models/finance/PostingRule";

export interface EvalScope {
  payload: Record<string, unknown>;
  item?: unknown;
  itemRoot?: string; // e.g. "lines" or "taxes"
  itemIndex?: number;
}

export interface ResolvedAccountSpec {
  kind: "byRole" | "byCode" | "fromPayload";
  value: string;
}

export interface ExpandedRuleLine {
  side: "D" | "C";
  account: ResolvedAccountSpec;
  amountMinor: number;
  rupees: number;
  partnerId?: string;
  dimensions?: Record<string, string>;
  tax?: Record<string, unknown>;
  label: string;
  lineIndex: number;
}

export class RuleEvaluatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuleEvaluatorError";
  }
}

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

function safeGet(obj: unknown, parts: string[]): unknown {
  let cur: unknown = obj;
  for (const part of parts) {
    if (FORBIDDEN_KEYS.has(part)) throw new RuleEvaluatorError(`Forbidden property access "${part}"`);
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(part)) {
      cur = cur[Number(part)];
      continue;
    }
    cur = Object.prototype.hasOwnProperty.call(cur, part) ? (cur as Record<string, unknown>)[part] : undefined;
  }
  return cur;
}

/** Resolve a dotted / `arr[].field` path against `item` (when inside `foreach`) or `payload`. */
export function resolvePath(path: string, scope: EvalScope): unknown {
  const trimmed = path.trim();
  if (!trimmed) return undefined;
  if (trimmed === "[]" || trimmed === `${scope.itemRoot}[]`) return scope.item;

  if (scope.item !== undefined && scope.itemRoot) {
    const prefix = `${scope.itemRoot}[].`;
    if (trimmed.startsWith(prefix)) {
      const rest = trimmed.slice(prefix.length).split(".").filter(Boolean);
      return safeGet(scope.item, rest);
    }
    // Also allow bare fields of the current object when `foreach` is active and payload doesn't shadow it
    const directParts = trimmed.split(".").filter(Boolean);
    if (typeof scope.item === "object" && scope.item !== null && Object.prototype.hasOwnProperty.call(scope.item, directParts[0])) {
      return safeGet(scope.item, directParts);
    }
  }

  return safeGet(scope.payload, trimmed.split(".").filter(Boolean));
}

/** Interpolate `{{path}}` placeholders in labels / dynamic role strings. */
export function interpolateTemplate(template: string, scope: EvalScope): string {
  return String(template ?? "")
    .replace(/\{\{([^}]+)\}\}/g, (_, expr: string) => {
      const val = resolvePath(expr, scope);
      return val === undefined || val === null ? "" : String(val);
    })
    .replace(/\s+/g, " ")
    .trim();
}

type Token =
  | { t: "num"; v: number }
  | { t: "str"; v: string }
  | { t: "bool"; v: boolean }
  | { t: "null" }
  | { t: "id"; v: string }
  | { t: "op"; v: string }
  | { t: "lp" }
  | { t: "rp" };

function tokenize(input: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") { out.push({ t: "lp" }); i += 1; continue; }
    if (ch === ")") { out.push({ t: "rp" }); i += 1; continue; }

    const three = input.slice(i, i + 3);
    if (three === "===" || three === "!==") {
      out.push({ t: "op", v: three });
      i += 3;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === "==" || two === "!=" || two === ">=" || two === "<=") {
      out.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if ("+-*/><!".includes(ch)) {
      out.push({ t: "op", v: ch });
      i += 1;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      const quote = ch;
      i += 1;
      let s = "";
      while (i < input.length && input[i] !== quote) {
        if (input[i] === "\\" && i + 1 < input.length) {
          s += input[i + 1];
          i += 2;
        } else {
          s += input[i];
          i += 1;
        }
      }
      if (i >= input.length) throw new RuleEvaluatorError(`Unterminated string literal in expression "${input}"`);
      i += 1;
      out.push({ t: "str", v: s });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(input[i + 1] ?? ""))) {
      let end = i;
      while (end < input.length && /[0-9.]/.test(input[end])) end += 1;
      const num = Number(input.slice(i, end));
      if (!Number.isFinite(num)) throw new RuleEvaluatorError(`Invalid number "${input.slice(i, end)}"`);
      out.push({ t: "num", v: num });
      i = end;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let end = i;
      while (end < input.length) {
        if (input.slice(end, end + 3) === "[].") {
          end += 3;
          continue;
        }
        if (/[a-zA-Z0-9_.]/.test(input[end])) {
          end += 1;
          continue;
        }
        break;
      }
      const id = input.slice(i, end);
      if (id === "true") out.push({ t: "bool", v: true });
      else if (id === "false") out.push({ t: "bool", v: false });
      else if (id === "null") out.push({ t: "null" });
      else out.push({ t: "id", v: id });
      i = end;
      continue;
    }
    throw new RuleEvaluatorError(`Unexpected character "${ch}" in expression "${input}"`);
  }
  return out;
}

class ExprParser {
  private pos = 0;
  constructor(private readonly tokens: Token[], private readonly scope: EvalScope) {}

  private peek(): Token | undefined { return this.tokens[this.pos]; }
  private consume(): Token | undefined { return this.tokens[this.pos++]; }

  parse(): unknown {
    const val = this.parseOr();
    if (this.pos < this.tokens.length) {
      throw new RuleEvaluatorError(`Unexpected trailing token in expression`);
    }
    return val;
  }

  private parseOr(): unknown {
    let left = this.parseAnd();
    while (this.peek()?.t === "op" && (this.peek() as { v: string }).v === "||") {
      this.consume();
      const right = this.parseAnd();
      left = Boolean(left) || Boolean(right);
    }
    return left;
  }

  private parseAnd(): unknown {
    let left = this.parseEq();
    while (this.peek()?.t === "op" && (this.peek() as { v: string }).v === "&&") {
      this.consume();
      const right = this.parseEq();
      left = Boolean(left) && Boolean(right);
    }
    return left;
  }

  private parseEq(): unknown {
    let left = this.parseRel();
    while (this.peek()?.t === "op" && ["==", "===", "!=", "!=="].includes((this.peek() as { v: string }).v)) {
      const op = (this.consume() as { v: string }).v;
      const right = this.parseRel();
      if (op === "==" || op === "===") left = left === right || (left == null && right == null);
      else left = !(left === right || (left == null && right == null));
    }
    return left;
  }

  private parseRel(): unknown {
    let left = this.parseAdd();
    while (this.peek()?.t === "op" && [">", ">=", "<", "<="].includes((this.peek() as { v: string }).v)) {
      const op = (this.consume() as { v: string }).v;
      const right = this.parseAdd();
      const l = left === undefined || left === null ? 0 : Number(left);
      const r = right === undefined || right === null ? 0 : Number(right);
      if (Number.isNaN(l) || Number.isNaN(r)) return false;
      if (op === ">") left = l > r;
      else if (op === ">=") left = l >= r;
      else if (op === "<") left = l < r;
      else left = l <= r;
    }
    return left;
  }

  private toNum(val: unknown): number {
    if (val === undefined || val === null || val === "") return 0;
    const n = Number(val);
    if (!Number.isFinite(n)) throw new RuleEvaluatorError(`Expected numeric value, got "${String(val)}"`);
    return n;
  }

  private parseAdd(): unknown {
    let left = this.parseMul();
    while (this.peek()?.t === "op" && ["+", "-"].includes((this.peek() as { v: string }).v)) {
      const op = (this.consume() as { v: string }).v;
      const right = this.parseMul();
      left = op === "+" ? this.toNum(left) + this.toNum(right) : this.toNum(left) - this.toNum(right);
    }
    return left;
  }

  private parseMul(): unknown {
    let left = this.parseUnary();
    while (this.peek()?.t === "op" && ["*", "/"].includes((this.peek() as { v: string }).v)) {
      const op = (this.consume() as { v: string }).v;
      const right = this.parseUnary();
      if (op === "*") left = this.toNum(left) * this.toNum(right);
      else {
        const denom = this.toNum(right);
        if (denom === 0) throw new RuleEvaluatorError("Division by zero in rule expression");
        left = this.toNum(left) / denom;
      }
    }
    return left;
  }

  private parseUnary(): unknown {
    const t = this.peek();
    if (t?.t === "op" && t.v === "!") {
      this.consume();
      return !Boolean(this.parseUnary());
    }
    if (t?.t === "op" && t.v === "-") {
      this.consume();
      return -this.toNum(this.parseUnary());
    }
    if (t?.t === "op" && t.v === "+") {
      this.consume();
      return +this.toNum(this.parseUnary());
    }
    return this.parsePrimary();
  }

  private parsePrimary(): unknown {
    const t = this.consume();
    if (!t) throw new RuleEvaluatorError("Unexpected end of expression");
    if (t.t === "num" || t.t === "str" || t.t === "bool") return t.v;
    if (t.t === "null") return null;
    if (t.t === "id") return resolvePath(t.v, this.scope);
    if (t.t === "lp") {
      const val = this.parseOr();
      const close = this.consume();
      if (close?.t !== "rp") throw new RuleEvaluatorError("Missing closing parenthesis in expression");
      return val;
    }
    throw new RuleEvaluatorError("Unexpected token in rule expression");
  }
}

export function evaluateNumericExpr(expr: string, scope: EvalScope): number {
  const val = new ExprParser(tokenize(expr), scope).parse();
  if (val === undefined || val === null) return 0;
  const n = Number(val);
  if (!Number.isFinite(n)) throw new RuleEvaluatorError(`Expression "${expr}" evaluated to non-numeric "${String(val)}"`);
  return n;
}

export function evaluateCondition(expr: string | undefined | null, scope: EvalScope): boolean {
  if (!expr || !expr.trim()) return true;
  return Boolean(new ExprParser(tokenize(expr), scope).parse());
}

/** Expand `lines` or `taxes[?itcEligible]` or `taxes[?!itcEligible]` into matched items + array root name. */
export function selectForeach(
  foreachExpr: string,
  payload: Record<string, unknown>,
): Array<{ root: string; item: unknown; index: number }> {
  const match = /^([a-zA-Z0-9_.]+)(?:\[\?(.+)\])?$/.exec(foreachExpr.trim());
  if (!match) throw new RuleEvaluatorError(`Invalid foreach expression "${foreachExpr}"`);
  const [, arrayPath, filterExpr] = match;
  const arr = resolvePath(arrayPath, { payload });
  if (!Array.isArray(arr)) return [];
  const root = arrayPath.split(".").pop() || arrayPath;
  const out: Array<{ root: string; item: unknown; index: number }> = [];
  arr.forEach((item, index) => {
    if (!filterExpr || evaluateCondition(filterExpr, { payload, item, itemRoot: root, itemIndex: index })) {
      out.push({ root, item, index });
    }
  });
  return out;
}

function resolveAccountSpec(ref: PostingRuleAccountRef, scope: EvalScope): ResolvedAccountSpec {
  if (ref.fromPayload) {
    const raw = resolvePath(ref.fromPayload, scope);
    return { kind: "fromPayload", value: raw === undefined || raw === null ? "" : String(raw) };
  }
  if (ref.byRole) {
    return { kind: "byRole", value: interpolateTemplate(ref.byRole, scope) };
  }
  if (ref.byCode) {
    return { kind: "byCode", value: interpolateTemplate(ref.byCode, scope) };
  }
  throw new RuleEvaluatorError("Posting rule line must specify byRole, byCode, or fromPayload");
}

function resolveDimensions(dimsPath: string | undefined, scope: EvalScope): Record<string, string> | undefined {
  if (!dimsPath) return undefined;
  const raw = resolvePath(dimsPath, scope);
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v !== undefined && v !== null && String(v).trim()) out[k] = String(v).trim();
  }
  return Object.keys(out).length ? out : undefined;
}

export interface RuleExpandInput {
  when?: string;
  amountUnit?: "major" | "minor";
  lines: PostingRuleLineSpec[];
}

export function expandPostingRule(
  rule: RuleExpandInput,
  payload: Record<string, unknown>,
): { matched: boolean; lines: ExpandedRuleLine[] } {
  if (!evaluateCondition(rule.when, { payload })) {
    return { matched: false, lines: [] };
  }
  const isMinor = rule.amountUnit === "minor";
  const out: ExpandedRuleLine[] = [];

  for (const spec of rule.lines) {
    const iterations: Array<EvalScope> = spec.foreach
      ? selectForeach(spec.foreach, payload).map((it) => ({
          payload,
          item: it.item,
          itemRoot: it.root,
          itemIndex: it.index,
        }))
      : [{ payload }];

    for (const scope of iterations) {
      if (!evaluateCondition(spec.when, scope)) continue;
      const rawAmount = evaluateNumericExpr(spec.amount, scope);
      const amountMinor = isMinor ? Math.round(rawAmount) : Math.round(rawAmount * 100);
      if (amountMinor === 0) continue;

      // Negative amounts flip side if someone wrote `credit = -delta`, else positive stays on declared side.
      const effectiveSide = amountMinor < 0 ? (spec.side === "D" ? "C" : "D") : spec.side;
      const absMinor = Math.abs(amountMinor);
      const partnerRaw = spec.partner ? resolvePath(spec.partner, scope) : undefined;
      const taxRaw = spec.tax ? resolvePath(spec.tax, scope) : undefined;

      out.push({
        side: effectiveSide,
        account: resolveAccountSpec(spec.account, scope),
        amountMinor: absMinor,
        rupees: Number((absMinor / 100).toFixed(2)),
        ...(partnerRaw ? { partnerId: String(partnerRaw) } : {}),
        ...(spec.dims ? { dimensions: resolveDimensions(spec.dims, scope) } : {}),
        ...(taxRaw && typeof taxRaw === "object" ? { tax: taxRaw as Record<string, unknown> } : {}),
        label: interpolateTemplate(spec.label, scope),
        lineIndex: out.length,
      });
    }
  }

  return { matched: true, lines: out };
}

