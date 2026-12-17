/**
 * HR-02 (Cross-module 09 p. 9): Safe arithmetic formula evaluator for salary structures.
 * Pure recursive-descent parser; never calls eval, Function, or dynamic property lookup.
 */

export class FormulaSyntaxError extends Error {
  status = 422;
  constructor(message: string) {
    super(message);
    this.name = "FormulaSyntaxError";
  }
}

type Tok =
  | { kind: "num"; value: number }
  | { kind: "id"; value: string }
  | { kind: "op"; value: "+" | "-" | "*" | "/" }
  | { kind: "lp" }
  | { kind: "rp" }
  | { kind: "comma" };

const FORBIDDEN_IDS = new Set(["__proto__", "prototype", "constructor", "eval", "function", "globalThis", "window", "process"]);
const ALLOWED_FUNCS = new Set(["min", "max", "round", "floor", "ceil", "abs"]);

function tokenizeFormula(input: string): Tok[] {
  const src = String(input ?? "").trim();
  if (!src) throw new FormulaSyntaxError("Salary component formula cannot be empty.");
  if (src.length > 256) throw new FormulaSyntaxError("Salary component formula exceeds maximum length.");

  const tokens: Tok[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "(") { tokens.push({ kind: "lp" }); i += 1; continue; }
    if (ch === ")") { tokens.push({ kind: "rp" }); i += 1; continue; }
    if (ch === ",") { tokens.push({ kind: "comma" }); i += 1; continue; }
    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      let j = i;
      let dots = 0;
      while (j < src.length && /[0-9.]/.test(src[j])) {
        if (src[j] === ".") dots += 1;
        j += 1;
      }
      if (dots > 1) throw new FormulaSyntaxError(`Malformed number in formula near "${src.slice(i, j)}"`);
      const num = Number(src.slice(i, j));
      if (!Number.isFinite(num)) throw new FormulaSyntaxError(`Invalid number "${src.slice(i, j)}"`);
      tokens.push({ kind: "num", value: num });
      i = j;
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      let j = i;
      while (j < src.length && /[a-zA-Z0-9_.]/.test(src[j])) j += 1;
      const ident = src.slice(i, j);
      if (
        ident.startsWith(".") ||
        ident.endsWith(".") ||
        ident.includes("..") ||
        ident.split(".").some((part) => FORBIDDEN_IDS.has(part))
      ) {
        throw new FormulaSyntaxError(`Disallowed identifier "${ident}" in formula.`);
      }
      tokens.push({ kind: "id", value: ident });
      i = j;
      continue;
    }
    throw new FormulaSyntaxError(`Unexpected character "${ch}" in salary formula.`);
  }
  return tokens;
}

export function validateSalaryFormula(formula: string): void {
  const tokens = tokenizeFormula(formula);
  // Dry-run parse against dummy zero environment to verify grammar and function whitelist
  parseTokens(tokens, {}, true);
}

function lookupVar(env: Record<string, number>, name: string): number {
  const parts = name.split(".");
  for (const part of parts) {
    if (FORBIDDEN_IDS.has(part)) throw new FormulaSyntaxError(`Forbidden variable "${name}".`);
  }
  if (Object.prototype.hasOwnProperty.call(env, name)) {
    const v = env[name];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  }
  const lower = name.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(env, lower)) {
    const v = env[lower];
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  }
  return 0;
}

function parseTokens(tokens: Tok[], env: Record<string, number>, syntaxOnly = false): number {
  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  function parseExpr(): number {
    let left = parseTerm();
    while (peek()?.kind === "op" && (peek() as any).value in { "+": 1, "-": 1 }) {
      const op = (consume() as Extract<Tok, { kind: "op" }>).value;
      const right = parseTerm();
      left = op === "+" ? left + right : left - right;
    }
    return left;
  }

  function parseTerm(): number {
    let left = parseUnary();
    while (peek()?.kind === "op" && ((peek() as any).value === "*" || (peek() as any).value === "/")) {
      const op = (consume() as Extract<Tok, { kind: "op" }>).value;
      const right = parseUnary();
      if (op === "/") {
        if (syntaxOnly) {
          left = right === 0 ? 0 : left / right;
        } else {
          left = right === 0 ? 0 : left / right;
        }
      } else {
        left = left * right;
      }
    }
    return left;
  }

  function parseUnary(): number {
    if (peek()?.kind === "op" && ((peek() as any).value === "+" || (peek() as any).value === "-")) {
      const op = (consume() as Extract<Tok, { kind: "op" }>).value;
      const v = parseUnary();
      return op === "-" ? -v : v;
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    const t = peek();
    if (!t) throw new FormulaSyntaxError("Unexpected end of salary formula.");
    if (t.kind === "num") {
      consume();
      return t.value;
    }
    if (t.kind === "lp") {
      consume();
      const val = parseExpr();
      if (peek()?.kind !== "rp") throw new FormulaSyntaxError("Expected closing ')' in salary formula.");
      consume();
      return val;
    }
    if (t.kind === "id") {
      consume();
      if (peek()?.kind === "lp") {
        const fn = t.value.toLowerCase();
        if (!ALLOWED_FUNCS.has(fn)) {
          throw new FormulaSyntaxError(`Unsupported function "${t.value}" in salary formula.`);
        }
        consume(); // '('
        const args: number[] = [];
        if (peek()?.kind !== "rp") {
          args.push(parseExpr());
          while (peek()?.kind === "comma") {
            consume();
            args.push(parseExpr());
          }
        }
        if (peek()?.kind !== "rp") throw new FormulaSyntaxError(`Expected ')' after arguments to "${fn}".`);
        consume();
        if (!args.length) throw new FormulaSyntaxError(`Function "${fn}" requires at least 1 argument.`);
        if (fn === "min") return Math.min(...args);
        if (fn === "max") return Math.max(...args);
        if (fn === "round") return Math.round(args[0]);
        if (fn === "floor") return Math.floor(args[0]);
        if (fn === "ceil") return Math.ceil(args[0]);
        if (fn === "abs") return Math.abs(args[0]);
      }
      return syntaxOnly ? 1 : lookupVar(env, t.value);
    }
    throw new FormulaSyntaxError(`Unexpected token "${t.kind}" in salary formula.`);
  }

  const out = parseExpr();
  if (pos !== tokens.length) {
    throw new FormulaSyntaxError("Unexpected trailing tokens in salary formula.");
  }
  return Number.isFinite(out) ? out : 0;
}

/** Evaluates a salary formula safely and returns exact integer minor units (paise). */
export function evaluateSalaryFormula(formula: string, env: Record<string, number>): number {
  const tokens = tokenizeFormula(formula);
  const raw = parseTokens(tokens, env, false);
  return Math.round(raw);
}

