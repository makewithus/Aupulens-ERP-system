import connectDB from "@/lib/db";
import PostingRule from "@/models/finance/PostingRule";
import Account from "@/models/finance/Account";
import BankingRule from "@/models/finance/BankingRule";
import { lookupCodingMemory, partnerKeysForVendor } from "@/lib/agents/codingMemory";
import { builtInRates } from "@/lib/country-packs/rateTables";

export type AssistFormKind = "bill" | "expense" | "journal";
export type AssistSource = "rule" | "coding_memory" | "keyword" | "llm";

export interface AssistSuggestion {
  accountId: string;
  accountCode: string;
  accountName: string;
  tdsSection?: string;
  hsnSacCode?: string;
  confidence: number;
  source: AssistSource;
  reason: string;
}

export interface AssistRequestInput {
  form: AssistFormKind;
  description?: string;
  vendorId?: string;
  vendorName?: string;
  gstin?: string;
  amount?: number;
  allowModelFallback?: boolean;
}

export interface AssistResponsePayload {
  suggestions: AssistSuggestion[];
  primary: AssistSuggestion | null;
  source: AssistSource | "none";
  latencyMs: number;
  usedModel: boolean;
}

const KEYWORD_TO_TERMS: Array<{ keywords: RegExp; accountTerms: RegExp; defaultTds?: string }> = [
  { keywords: /\brent\b|\blease\b|\boffice\s+space\b/i, accountTerms: /rent|lease/i, defaultTds: "194I" },
  { keywords: /\blegal\b|\badvocate\b|\baudit\b|\bconsult(?:ing|ant)\b|\bprofessional\b/i, accountTerms: /legal|audit|professional|consult/i, defaultTds: "194J" },
  { keywords: /\bfreight\b|\bcourier\b|\btransport\b|\bcontractor\b|\blogistic/i, accountTerms: /freight|transport|logistics|delivery|contractor/i, defaultTds: "194C" },
  { keywords: /\baws\b|\bgcp\b|\bazure\b|\bcloud\b|\bsoftware\b|\bsaas\b|\bsubscription/i, accountTerms: /cloud|software|it|saas|subscription|computer/i },
  { keywords: /\btravel\b|\bflight\b|\bhotel\b|\bconveyance\b|\buber\b/i, accountTerms: /travel|conveyance|hotel/i },
  { keywords: /\belectricity\b|\bpower\b|\bwater\b|\butilit/i, accountTerms: /electricity|power|utilit/i },
  { keywords: /\bmarket(?:ing)?\b|\badvertis/i, accountTerms: /market|advertis|promotion/i },
  { keywords: /\brepair\b|\bmaintenance\b/i, accountTerms: /repair|maintenance/i },
  { keywords: /\bfuel\b|\bdiesel\b|\bpetrol\b/i, accountTerms: /fuel|diesel|petrol|vehicle/i },
  { keywords: /\bsupplies\b|\bstationery\b|\bconsumables?\b/i, accountTerms: /supplies|stationery|consumable|office/i },
];

function escapeNeedle(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function detectTdsHint(description: string, amount?: number): string | undefined {
  for (const row of KEYWORD_TO_TERMS) {
    if (row.defaultTds && row.keywords.test(description)) {
      if (row.defaultTds === "194I" && typeof amount === "number" && amount > 0 && amount < 50_000) {
        return undefined; // Under ₹50k/month threshold per pack
      }
      try {
        const rates = builtInRates("IN", "tds_rates");
        if (Array.isArray(rates) && rates.some((r: any) => r.key === row.defaultTds)) {
          return row.defaultTds;
        }
      } catch {
        return row.defaultTds;
      }
      return row.defaultTds;
    }
  }
  return undefined;
}

/**
 * S6-EXP-07 / S6-EXP-08: Ultra-fast (<150 ms target) coding autocomplete endpoint backend.
 * Priority hierarchy:
 *  1) Active `PostingRule` / `BankingRule` deterministic matches (`source: "rule"`)
 *  2) Historical vendor/description `CodingMemory` (`source: "coding_memory"`)
 *  3) Keyword match against tenant `Account` chart (`source: "keyword"`)
 *  4) Optional `llm.run` fast-tier fallback ONLY when explicitly requested AND deterministic tiers miss.
 */
export async function getFormAssistSuggestions(
  tenantId: string,
  input: AssistRequestInput,
): Promise<AssistResponsePayload> {
  const startedAt = performance.now();
  await connectDB();

  const description = (input.description ?? "").trim();
  const vendorName = (input.vendorName ?? "").trim();
  const text = `${vendorName} ${description}`.trim();
  const suggestions: AssistSuggestion[] = [];
  const seenAccountIds = new Set<string>();

  const pushUnique = (s: AssistSuggestion) => {
    if (!s.accountId || seenAccountIds.has(s.accountId)) return;
    seenAccountIds.add(s.accountId);
    suggestions.push(s);
  };

  // Tier 1: Declarative PostingRule & BankingRule (0 model calls)
  const keys = partnerKeysForVendor({
    vendorId: input.vendorId,
    name: input.vendorName,
    gstin: input.gstin,
  });
  const rawKeys = keys.map((k) => k.replace(/^[^:]+:/, "").toLowerCase()).filter(Boolean);
  const slugCandidates = Array.from(
    new Set([...rawKeys, ...rawKeys.map((rk) => escapeNeedle(rk))].filter(Boolean)),
  );

  if (text || slugCandidates.length > 0) {
    const eventTypes =
      input.form === "expense"
        ? ["expense.posted", "purchase.bill.posted"]
        : ["purchase.bill.posted", "expense.posted"];
    const rules = await PostingRule.find({
      tenantId,
      active: true,
      eventType: { $in: eventTypes },
    })
      .sort({ version: -1 })
      .limit(20)
      .lean<Array<{ _id: unknown; version: number; when?: string; lines?: Array<{ side: string; account?: { byCode?: string; byRole?: string }; label?: string }> }>>();

    for (const rule of rules) {
      const whenLower = (rule.when ?? "").toLowerCase();
      const matched =
        (slugCandidates.length > 0 && slugCandidates.some((sc) => whenLower.includes(sc))) ||
        (description.length >= 3 && whenLower.includes(escapeNeedle(description)));
      if (!matched) continue;

      const debitLine = (rule.lines ?? []).find((l) => l.side === "D" && l.account?.byCode);
      if (!debitLine?.account?.byCode) continue;

      const acct = await Account.findOne({ tenantId, code: debitLine.account.byCode })
        .select("_id code name")
        .lean<{ _id: unknown; code?: string; name?: string } | null>();
      if (!acct) continue;

      pushUnique({
        accountId: String(acct._id),
        accountCode: acct.code ?? debitLine.account.byCode,
        accountName: acct.name ?? debitLine.label ?? debitLine.account.byCode,
        tdsSection: detectTdsHint(text, input.amount),
        confidence: 0.98,
        source: "rule",
        reason: `Matched active PostingRule v${rule.version}`,
      });
    }

    if (suggestions.length === 0 && description) {
      const bankingRules = await BankingRule.find({ tenantId, isActive: { $ne: false } })
        .limit(20)
        .lean<Array<{ _id: unknown; name?: string; pattern?: string; matchValue?: string; accountId?: unknown }>>();
      const descLower = text.toLowerCase();
      for (const br of bankingRules) {
        const needle = (br.matchValue || br.pattern || "").toLowerCase();
        if (needle && descLower.includes(needle) && br.accountId) {
          const acct = await Account.findOne({ _id: br.accountId, tenantId })
            .select("_id code name")
            .lean<{ _id: unknown; code?: string; name?: string } | null>();
          if (acct) {
            pushUnique({
              accountId: String(acct._id),
              accountCode: acct.code ?? "",
              accountName: acct.name ?? "",
              tdsSection: detectTdsHint(text, input.amount),
              confidence: 0.95,
              source: "rule",
              reason: `Matched rule "${br.name ?? needle}"`,
            });
          }
        }
      }
    }
  }

  // Tier 2: Vendor + Description CodingMemory (0 model calls)
  if (keys.length > 0) {
    const mem = await lookupCodingMemory(
      tenantId,
      { vendorId: input.vendorId, name: input.vendorName, gstin: input.gstin },
      description,
    );
    if (mem?.accountId) {
      pushUnique({
        accountId: String(mem.accountId),
        accountCode: mem.accountCode ?? "",
        accountName: mem.accountName ?? "Vendor historical ledger",
        tdsSection: mem.tdsSection || detectTdsHint(text, input.amount),
        hsnSacCode: mem.hsnSacCode,
        confidence: mem.autoApprovePattern ? 0.96 : 0.9,
        source: "coding_memory",
        reason: `Coding memory (${mem.count} prior use(s)${mem.autoApprovePattern ? ", approved pattern" : ""})`,
      });
    }
  }

  // Tier 3: Fast keyword lookup on tenant COA (ranked by multi-token overlap)
  if (suggestions.length < 3 && text.length >= 2) {
    const accounts = await Account.find({
      tenantId,
      internal_group: { $in: ["expense", "asset", "liability"] },
      isGroup: { $ne: true },
    })
      .select("_id code name accountClass")
      .limit(120)
      .lean<Array<{ _id: unknown; code?: string; name?: string }>>();

    const queryTokens = text.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
    const tier3Scored: Array<{ acct: { _id: unknown; code?: string; name?: string }; score: number }> = [];

    for (const acct of accounts) {
      const name = acct.name ?? "";
      const lowerName = name.toLowerCase();
      let score = 0;
      for (const pattern of KEYWORD_TO_TERMS) {
        if (pattern.keywords.test(text) && pattern.accountTerms.test(name)) {
          score += 50;
        }
      }
      for (const tok of queryTokens) {
        if (lowerName.includes(tok)) score += 15;
      }
      if (score > 0) tier3Scored.push({ acct, score });
    }

    tier3Scored.sort((a, b) => b.score - a.score);
    for (const { acct, score } of tier3Scored.slice(0, 3)) {
      pushUnique({
        accountId: String(acct._id),
        accountCode: acct.code ?? "",
        accountName: acct.name ?? "",
        tdsSection: detectTdsHint(text, input.amount),
        confidence: score >= 60 ? 0.85 : 0.72,
        source: "keyword",
        reason: `Matched ledger keyword "${acct.name}"`,
      });
    }
  }

  // Tier 4: Optional model fallback ONLY when deterministic tiers returned 0 hits & requested
  let usedModel = false;
  if (suggestions.length === 0 && input.allowModelFallback && text.length >= 4) {
    try {
      const { llm } = await import("@/lib/llm");
      const timeoutMs = Math.max(20, 120 - Math.round(performance.now() - startedAt));
      const raceOut = await Promise.race([
        llm.run({
          tenantId,
          agentId: input.form === "expense" ? "expense-agent" : "ap-clerk",
          tier: "fast",
          system: "Return JSON {accountCode, reason} for an Indian accounting expense ledger.",
          input: [{ type: "text", text }],
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
      ]);
      if (raceOut && (raceOut as any).output?.accountCode) {
        const code = String((raceOut as any).output.accountCode);
        const acct = await Account.findOne({ tenantId, code })
          .select("_id code name")
          .lean<{ _id: unknown; code?: string; name?: string } | null>();
        if (acct) {
          usedModel = true;
          pushUnique({
            accountId: String(acct._id),
            accountCode: acct.code ?? code,
            accountName: acct.name ?? code,
            tdsSection: detectTdsHint(text, input.amount),
            confidence: 0.7,
            source: "llm",
            reason: (raceOut as any).output.reason || "Fast-tier AI suggestion",
          });
        }
      }
    } catch {
      // Never fail typing autocomplete on optional LLM fallback errors
    }
  }

  const latencyMs = Math.max(1, Math.round(performance.now() - startedAt));
  const primary = suggestions[0] ?? null;

  return {
    suggestions,
    primary,
    source: primary ? primary.source : "none",
    latencyMs,
    usedModel,
  };
}

