import { CommandError } from "./errors";
import { redactPii } from "@/lib/compliance/audit";
import * as llm from "@/lib/llm";
import {
  commandsForActor,
  getCommand,
  serializeCommandCatalogForPrompt,
  type ActorScope,
} from "./registry";
import type {
  CommandDefinition,
  IntentFrame,
  IntentFrameCommand,
  IntentFrameSlot,
  Resolution,
} from "./types";

/**
 * PRD §70 / FTG §70 DAA-03 + DA-C02 (GT-DA-11):
 * 1. Deterministic phrase grammar tries fast exact span extraction first (0 LLM calls).
 * 2. Model fallback (`llm.run` tier: "fast") receives ONLY masked text and the actor's
 *    permission-filtered command catalog.
 * 3. Every model output passes `verifyIntentFrame`: unauthorized commandIds, invented
 *    account/tax fields (`accountId`, `glCode`, `taxRate`, `tdsRate`, `gstRate`), and
 *    off-text invented spans are stripped and counted in `contractBreaches`.
 */

const FORBIDDEN_MODEL_SLOT_NAMES = new Set([
  "accountid",
  "glcode",
  "accountcode",
  "taxrate",
  "tdsrate",
  "gstrate",
  "entityid",
  "tenantid",
  "amountminor",
  "journallines",
  "postingrule",
]);

const MONEY_TOKEN_RE = /(?:₹|rs\.?|inr)\s*[\d,]+(?:\.\d{1,2})?(?:\s*(?:k|l|lac|lacs|lakh|lakhs|cr|crore|crores))?|\b\d[\d,]*(?:\.\d{1,2})?(?:\s*(?:k|l|lac|lacs|lakh|lakhs|cr|crore|crores)|(?:\s*(?:rupees?|inr)))/i;

const INTENT_FRAME_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["commands", "unsupported"],
  properties: {
    commands: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["commandId", "slots", "stepRefs"],
        properties: {
          commandId: { type: "string" },
          slots: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["name", "text", "start", "end"],
              properties: {
                name: { type: "string" },
                text: { type: ["string", "null"] },
                start: { type: ["integer", "null"] },
                end: { type: ["integer", "null"] },
              },
            },
          },
          stepRefs: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["slot", "step", "field"],
              properties: {
                slot: { type: "string" },
                step: { type: "integer" },
                field: { type: "string" },
              },
            },
          },
        },
      },
    },
    unsupported: { type: ["string", "null"] },
  },
};

function makeSpanSlot(sourceText: string, name: string, value: string | null | undefined, searchFrom = 0): IntentFrameSlot {
  if (!value || !value.trim()) return { name, text: null, start: null, end: null };
  const trimmed = value.trim();
  const idx = sourceText.indexOf(trimmed, searchFrom);
  const finalIdx = idx >= 0 ? idx : sourceText.toLowerCase().indexOf(trimmed.toLowerCase(), searchFrom);
  if (finalIdx < 0) return { name, text: trimmed, start: null, end: null };
  return {
    name,
    text: sourceText.slice(finalIdx, finalIdx + trimmed.length),
    start: finalIdx,
    end: finalIdx + trimmed.length,
  };
}

function cleanTrailPunct(s: string): string {
  return s.replace(/[.,;!?]+$/, "").trim();
}

function stripOptionalDateClause(sourceText: string, fragment: string): { main: string; dateText: string | null } {
  const m = fragment.match(/\s+(?:on|dated?)\s+(today|yesterday|tomorrow|\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/-]\d{1,2}[/-]\d{4}|\d{1,2}\s+[a-z]{3,9}(?:\s+\d{4})?)\s*$/i);
  if (!m) {
    const trailingRel = fragment.match(/\s+(yesterday|today|tomorrow)\s*$/i);
    if (!trailingRel) return { main: fragment.trim(), dateText: null };
    return {
      main: fragment.slice(0, trailingRel.index).trim(),
      dateText: sourceText.includes(trailingRel[1]) ? trailingRel[1] : null,
    };
  }
  return { main: fragment.slice(0, m.index).trim(), dateText: cleanTrailPunct(m[1]) };
}

function extractPaymentBodySlots(text: string, bodyRaw: string, amtToken: string | null, dateText: string | null): IntentFrameSlot[] {
  const afterAmtStart = amtToken ? (bodyRaw.indexOf(amtToken) >= 0 ? bodyRaw.indexOf(amtToken) + amtToken.length : 0) : 0;
  const beforeTo = bodyRaw.slice(afterAmtStart).trim();

  // Extract "... [from/via <bank>] to <party> [from/via <bank>]" in any clause order.
  const toMatch = beforeTo.match(/^(.*?)\bto\s+(.+)$/i);
  let accountHint = "";
  let partyRaw: string | null = null;
  let bankRaw: string | null = null;

  const parseBankAndAccount = (segment: string) => {
    const bankOnly = segment.match(/^(?:(.*?)\s+)?(?:from|via)\s+(.+)$/i);
    if (!bankOnly) return { acct: segment.trim(), bank: null as string | null };
    const acctBefore = (bankOnly[1] ?? "").replace(/^(?:for|as)\s+/i, "").trim();
    const afterBank = bankOnly[2].trim();
    const trailingFor = afterBank.match(/^(.+?)\s+(?:for|against)\s+(.+)$/i);
    if (trailingFor) {
      return { acct: acctBefore || trailingFor[2].trim(), bank: trailingFor[1].trim() };
    }
    return { acct: acctBefore, bank: afterBank };
  };

  if (toMatch) {
    const headParsed = parseBankAndAccount(toMatch[1].replace(/^(?:for|as)\s+/i, "").trim());
    accountHint = headParsed.acct;
    bankRaw = headParsed.bank;

    const afterTo = toMatch[2].trim();
    const bankMatch = afterTo.match(/^(.+?)\s+(?:from|via)\s+(.+)$/i);
    if (bankMatch) {
      partyRaw = bankMatch[1].trim();
      const afterBank = bankMatch[2].trim();
      const trailingFor = afterBank.match(/^(.+?)\s+(?:for|against)\s+(.+)$/i);
      if (trailingFor) {
        bankRaw = bankRaw ?? trailingFor[1].trim();
        if (!accountHint) accountHint = trailingFor[2].trim();
      } else {
        bankRaw = bankRaw ?? afterBank;
      }
    } else {
      partyRaw = afterTo;
    }
  } else {
    const bodyParsed = parseBankAndAccount(beforeTo);
    if (bodyParsed.bank) {
      accountHint = bodyParsed.acct;
      bankRaw = bodyParsed.bank;
    }
  }

  // Clean tax phrase out of account hint if present
  const taxPhrase = text.match(/\b((?:tds|gst|incl\.?\s*\d+%|plus\s*\d+%)[^,.]*)/i)?.[1] ?? null;
  if (accountHint) {
    accountHint = accountHint.replace(/\b(?:excl\.?|incl\.?|with|plus)\s+\d+%\s*gst\b/gi, "").trim();
  }
  if (/^(?:the\s+)?(?:vendor|supplier|party|someone)$/i.test(partyRaw ?? "")) partyRaw = null;
  if (/^(?:the\s+)?(?:vendor|supplier|party|someone)$/i.test(accountHint)) accountHint = "";

  return [
    ...(amtToken ? [makeSpanSlot(text, "amount", amtToken)] : []),
    ...(partyRaw ? [makeSpanSlot(text, "party", partyRaw)] : []),
    ...(accountHint ? [makeSpanSlot(text, "account", accountHint)] : []),
    ...(bankRaw ? [makeSpanSlot(text, "bank", bankRaw)] : []),
    ...(taxPhrase ? [makeSpanSlot(text, "tax", taxPhrase)] : []),
    ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
  ];
}

/** Deterministic keyword fallback used when the model parser is unavailable. */
export function extractFallbackSlotsForCommand(rawText: string, commandId: string): IntentFrameSlot[] {
  const text = rawText.trim();
  const amtToken = text.match(MONEY_TOKEN_RE)?.[0] ?? null;
  const { main, dateText } = stripOptionalDateClause(text, cleanTrailPunct(text));

  if (commandId === "fin.payment.make") {
    const body = main.replace(/^(?:please\s+)?(?:paid|pay|make\s+payment(?:\s+of)?|remit(?:ted)?|settle)\s*/i, "");
    return extractPaymentBodySlots(text, body, amtToken, dateText);
  }
  if (commandId === "fin.receipt.record" || commandId === "fin.accrual.create" || commandId === "fin.transfer.bank" || commandId === "fin.journal.reclass") {
    return [
      ...(amtToken ? [makeSpanSlot(text, "amount", amtToken)] : []),
      ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
    ];
  }
  if (commandId.startsWith("ask.")) {
    return [{ name: "query", text, start: 0, end: text.length }];
  }
  if (commandId === "sales.quote.create") {
    const m = text.match(/^(?:please\s+)?(?:create|draft)\s+(?:a\s+)?(?:sales\s+)?quot(?:e|ation)\s+(?:of\s+)?(.+?)\s+for\s+(.+?)\s+(?:for|on|item)\s+(.+)$/i);
    if (m) {
      return [
        ...(amtToken ? [makeSpanSlot(text, "amount", amtToken)] : []),
        makeSpanSlot(text, "party", cleanTrailPunct(m[2])),
        makeSpanSlot(text, "item", cleanTrailPunct(m[3])),
        ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
      ];
    }
  }
  if (commandId === "log.shipment.create") {
    const m = text.match(/shipment\s+(?:from\s+)?(.+?)\s+to\s+([^\s,.]+(?:\s+[A-Za-z]+)?)/i);
    if (m) {
      return [
        makeSpanSlot(text, "origin", cleanTrailPunct(m[1])),
        makeSpanSlot(text, "destination", cleanTrailPunct(m[2])),
        ...(amtToken ? [makeSpanSlot(text, "amount", amtToken)] : []),
      ];
    }
  }
  return [];
}

function parseKeywordFallback(rawText: string, permitted: Set<string>): IntentFrame | null {
  const text = rawText.trim();
  if (!text) return null;
  const pick = (id: string): IntentFrame => ({
    commands: [{ commandId: id, slots: extractFallbackSlotsForCommand(text, id), stepRefs: [] }],
    unsupported: null,
  });

  if (/^(?:please\s+)?(?:paid|pay|make\s+payment|remit(?:ted)?|settle)\b/i.test(text) && permitted.has("fin.payment.make")) {
    return pick("fin.payment.make");
  }
  if (/\b(?:received|record\s+receipt|collect(?:ed)?)\b/i.test(text) && permitted.has("fin.receipt.record")) {
    return pick("fin.receipt.record");
  }
  if (/\b(?:transfer|contra)\b/i.test(text) && permitted.has("fin.transfer.bank")) {
    return pick("fin.transfer.bank");
  }
  if (/\b(?:reclass|reclassify)\b/i.test(text) && permitted.has("fin.journal.reclass")) {
    return pick("fin.journal.reclass");
  }
  if (/\b(?:accrue|accrual|provision)\b/i.test(text) && permitted.has("fin.accrual.create")) {
    return pick("fin.accrual.create");
  }
  return null;
}

/** Fast deterministic phrase grammar for common Finance/Ask/Admin launch commands. */
export function parseWithGrammar(rawText: string, actor: ActorScope): IntentFrame | null {
  const text = rawText.trim();
  if (!text) return null;
  const permitted = new Set(commandsForActor(actor).map((d) => d.id));

  // 1. Bank transfer: "Transfer ₹2,00,000 from HDFC to ICICI [on ...]"
  const transferMatch = text.match(/^(?:please\s+)?transfer\s+(.+?)\s+from\s+(.+?)\s+(?:to|into)\s+(.+)$/i);
  if (transferMatch && permitted.has("fin.transfer.bank")) {
    const amtMatch = transferMatch[1].match(MONEY_TOKEN_RE);
    const { main: toBankRaw, dateText } = stripOptionalDateClause(text, cleanTrailPunct(transferMatch[3]));
    if (amtMatch?.[0]) {
      return {
        commands: [
          {
            commandId: "fin.transfer.bank",
            slots: [
              makeSpanSlot(text, "amount", amtMatch[0]),
              makeSpanSlot(text, "fromBank", cleanTrailPunct(transferMatch[2])),
              makeSpanSlot(text, "toBank", toBankRaw),
              ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
            ],
            stepRefs: [],
          },
        ],
        unsupported: null,
      };
    }
  }

  // 2. Journal reclass: "Reclassify ₹25,000 from Office Supplies to Software"
  const reclassMatch = text.match(/^(?:please\s+)?reclass(?:ify)?\s+(.+?)\s+from\s+(.+?)\s+(?:to|into)\s+(.+)$/i);
  if (reclassMatch && permitted.has("fin.journal.reclass")) {
    const amtMatch = reclassMatch[1].match(MONEY_TOKEN_RE);
    const { main: toAcctRaw, dateText } = stripOptionalDateClause(text, cleanTrailPunct(reclassMatch[3]));
    if (amtMatch?.[0]) {
      return {
        commands: [
          {
            commandId: "fin.journal.reclass",
            slots: [
              makeSpanSlot(text, "amount", amtMatch[0]),
              makeSpanSlot(text, "fromAccount", cleanTrailPunct(reclassMatch[2])),
              makeSpanSlot(text, "toAccount", toAcctRaw),
              ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
            ],
            stepRefs: [],
          },
        ],
        unsupported: null,
      };
    }
  }

  // 3. Accrual: "Accrue ₹45,000 [for] audit fee [to Deloitte]"
  const accrueMatch = text.match(/^(?:please\s+)?accrue\s+(.+)$/i);
  if (accrueMatch && permitted.has("fin.accrual.create")) {
    const amtMatch = accrueMatch[1].match(MONEY_TOKEN_RE);
    if (amtMatch?.[0]) {
      const afterAmt = accrueMatch[1]
        .slice((amtMatch.index ?? 0) + amtMatch[0].length)
        .trim()
        .replace(/^(?:for|of)\s+/i, "")
        .trim();
      const { main, dateText } = stripOptionalDateClause(text, cleanTrailPunct(afterAmt));
      const partySplit = main.match(/^(.+?)\s+(?:to|from)\s+(.+)$/i);
      return {
        commands: [
          {
            commandId: "fin.accrual.create",
            slots: [
              makeSpanSlot(text, "amount", amtMatch[0]),
              makeSpanSlot(text, "account", partySplit ? partySplit[1].trim() : main),
              ...(partySplit ? [makeSpanSlot(text, "party", partySplit[2].trim())] : []),
              ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
            ],
            stepRefs: [],
          },
        ],
        unsupported: null,
      };
    }
  }

  // 4. Customer receipt: "Received ₹1,50,000 from Acme into HDFC"
  const receiptMatch = text.match(/^(?:please\s+)?(?:received|record\s+receipt(?:\s+of)?|collect(?:ed)?)\s+(.+?)\s+from\s+(.+)$/i);
  if (receiptMatch && permitted.has("fin.receipt.record")) {
    const amtMatch = receiptMatch[1].match(MONEY_TOKEN_RE);
    if (amtMatch?.[0]) {
      const { main: rest, dateText } = stripOptionalDateClause(text, cleanTrailPunct(receiptMatch[2]));
      const bankSplit = rest.match(/^(.+?)\s+(?:into|to|in|via)\s+(.+)$/i);
      // A TDS phrase wins over a GST one ("incl GST 18%, less TDS 10%"), and "10% TDS" / "no TDS" keep their leading words.
      const taxMatch = text.match(/((?:\d+(?:\.\d+)?\s*%\s*|\b(?:no|without)\s+)?\btds\b(?:\s*(?:@|at|of|:)?\s*\d+(?:\.\d+)?\s*%)?)/i) ?? text.match(/\b(gst\b[^,.]*)/i);
      return {
        commands: [
          {
            commandId: "fin.receipt.record",
            slots: [
              makeSpanSlot(text, "amount", amtMatch[0]),
              makeSpanSlot(text, "party", bankSplit ? bankSplit[1].trim() : rest),
              ...(bankSplit ? [makeSpanSlot(text, "bank", bankSplit[2].trim())] : []),
              ...(taxMatch?.[1] ? [makeSpanSlot(text, "tax", taxMatch[1])] : []),
              ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
            ],
            stepRefs: [],
          },
        ],
        unsupported: null,
      };
    }
  }

  // 5. Payment / Expense payment: "Paid ₹60,000 [rent] to Sharma [from HDFC] [on 2026-10-15]"
  const payMatch = text.match(/^(?:please\s+)?(?:paid|pay|make\s+payment(?:\s+of)?|remit(?:ted)?)\s+(.+)$/i);
  if (payMatch && permitted.has("fin.payment.make")) {
    const amtMatch = payMatch[1].match(MONEY_TOKEN_RE);
    if (amtMatch?.[0]) {
      const { main: bodyRaw, dateText } = stripOptionalDateClause(text, cleanTrailPunct(payMatch[1]));
      return {
        commands: [
          {
            commandId: "fin.payment.make",
            slots: extractPaymentBodySlots(text, bodyRaw, amtMatch[0], dateText),
            stepRefs: [],
          },
        ],
        unsupported: null,
      };
    }
  }

  // 6. Admin permission grant: "Grant finance.close.override permission to Priya"
  const grantMatch = text.match(/^grant\s+([a-z0-9._-]+)\s+(?:permission\s+|access\s+)?to\s+(.+)$/i);
  if (grantMatch && permitted.has("admin.access.grant")) {
    return {
      commands: [
        {
          commandId: "admin.access.grant",
          slots: [
            makeSpanSlot(text, "grantPermission", grantMatch[1]),
            makeSpanSlot(text, "user", cleanTrailPunct(grantMatch[2])),
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };
  }

  // 7. Ask questions: "Why did ... / What is our ... / Show ..."
  if (/^(?:what|why|how|show|explain|which|compare|search|find)\b/i.test(text)) {
    const cmdId = /\b(search|find)\b/i.test(text) && permitted.has("ask.search")
      ? "ask.search"
      : /\b(kpi|cash balance|receivables today|overdues? today)\b/i.test(text) && permitted.has("ask.kpi")
        ? "ask.kpi"
        : "ask.statement";
    if (permitted.has(cmdId)) {
      return {
        commands: [
          {
            commandId: cmdId,
            slots: [{ name: "query", text, start: 0, end: text.length }],
            stepRefs: [],
          },
        ],
        unsupported: null,
      };
    }
  }

  // 8. Stage 7 Sales quote: "Create quote of ₹50,000 for Acme Traders for Cloud Implementation"
  const quoteMatch = text.match(/^(?:please\s+)?(?:create|draft)\s+(?:a\s+)?(?:sales\s+)?quot(?:e|ation)\s+(?:of\s+)?(.+?)\s+for\s+(.+?)\s+(?:for|of|item)\s+(.+)$/i);
  if (quoteMatch && permitted.has("sales.quote.create")) {
    const amtMatch = quoteMatch[1].match(MONEY_TOKEN_RE);
    const { main: itemRaw, dateText } = stripOptionalDateClause(text, cleanTrailPunct(quoteMatch[3]));
    if (amtMatch?.[0]) {
      return {
        commands: [
          {
            commandId: "sales.quote.create",
            slots: [
              makeSpanSlot(text, "amount", amtMatch[0]),
              makeSpanSlot(text, "party", cleanTrailPunct(quoteMatch[2])),
              makeSpanSlot(text, "item", itemRaw),
              ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
            ],
            stepRefs: [],
          },
        ],
        unsupported: null,
      };
    }
  }

  // 9. Stage 7 Procurement requisition: "Request 20 Laptops for procurement" / "Create purchase requisition for 20 Laptops"
  const reqMatch =
    text.match(/^(?:please\s+)?(?:create|raise)\s+(?:a\s+)?(?:purchase\s+)?requisition\s+(?:for\s+)?(\d+(?:\.\d+)?)\s+(?:units?\s+of\s+)?(.+)$/i) ??
    text.match(/^(?:please\s+)?request\s+(\d+(?:\.\d+)?)\s+(?:units?\s+of\s+)?(.+?)\s+for\s+procurement$/i);
  if (reqMatch && permitted.has("proc.requisition.create")) {
    const { main: itemRaw, dateText } = stripOptionalDateClause(text, cleanTrailPunct(reqMatch[2]));
    return {
      commands: [
        {
          commandId: "proc.requisition.create",
          slots: [
            makeSpanSlot(text, "quantity", reqMatch[1]),
            makeSpanSlot(text, "item", itemRaw),
            ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };
  }

  // 10. Stage 7 Inventory stock transfer: "Stock transfer 25 Steel Rods [inside warehouse]"
  const stockXferMatch = text.match(/^(?:please\s+)?stock\s+transfer\s+(\d+(?:\.\d+)?)\s+(?:units?\s+of\s+)?(.+?)(?:\s+inside\s+warehouse|\s+internal)?$/i);
  if (stockXferMatch && permitted.has("inv.stock.transfer")) {
    return {
      commands: [
        {
          commandId: "inv.stock.transfer",
          slots: [
            makeSpanSlot(text, "quantity", stockXferMatch[1]),
            makeSpanSlot(text, "item", cleanTrailPunct(stockXferMatch[2])),
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };
  }

  // 11. Stage 7 Manufacturing order: "Produce 50 Electric Motors" / "Create manufacturing order for 50 Electric Motors"
  const mfgMatch = text.match(/^(?:please\s+)?(?:produce|create\s+(?:a\s+)?manufacturing\s+order\s+for)\s+(\d+(?:\.\d+)?)\s+(?:units?\s+of\s+)?(.+)$/i);
  if (mfgMatch && permitted.has("mfg.order.create")) {
    const { main: itemRaw, dateText } = stripOptionalDateClause(text, cleanTrailPunct(mfgMatch[2]));
    return {
      commands: [
        {
          commandId: "mfg.order.create",
          slots: [
            makeSpanSlot(text, "quantity", mfgMatch[1]),
            makeSpanSlot(text, "item", itemRaw),
            ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };
  }

  // 12. Stage 7 HR leave decision (always sensitive / SoD): "Approve leave for Rohan Verma" / "Reject leave for Priya"
  const leaveMatch = text.match(/^(?:please\s+)?(approve|reject)\s+leave\s+(?:request\s+)?(?:for\s+)?(.+)$/i);
  if (leaveMatch && permitted.has("hr.leave.decide")) {
    return {
      commands: [
        {
          commandId: "hr.leave.decide",
          slots: [
            makeSpanSlot(text, "decision", leaveMatch[1]),
            makeSpanSlot(text, "employee", cleanTrailPunct(leaveMatch[2])),
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };
  }

  // 13. Stage 7 CRM case: "Open support case for Acme Traders: Shipment delayed by 2 days"
  const caseMatch = text.match(/^(?:please\s+)?(?:open|log|create)\s+(?:a\s+)?(?:support\s+)?case\s+(?:for\s+)?(.+?)\s*[:\-]\s*(.+)$/i);
  if (caseMatch && permitted.has("crm.case.create")) {
    return {
      commands: [
        {
          commandId: "crm.case.create",
          slots: [
            makeSpanSlot(text, "party", cleanTrailPunct(caseMatch[1])),
            makeSpanSlot(text, "subject", cleanTrailPunct(caseMatch[2])),
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };
  }

  // 14. Stage 7 Logistics shipment: "Book shipment from Mumbai to Delhi via road [for ₹1,50,000]"
  const shipMatch = text.match(/^(?:please\s+)?(?:book|create)\s+(?:a\s+)?shipment\s+(?:from\s+)?(.+?)\s+to\s+(.+?)(?:\s+via\s+(air|sea|road|rail|courier))?(?:\s+for\s+(.+))?$/i);
  if (shipMatch && permitted.has("log.shipment.create")) {
    const amtToken = shipMatch[4]?.match(MONEY_TOKEN_RE)?.[0] ?? null;
    return {
      commands: [
        {
          commandId: "log.shipment.create",
          slots: [
            makeSpanSlot(text, "origin", cleanTrailPunct(shipMatch[1])),
            makeSpanSlot(text, "destination", cleanTrailPunct(shipMatch[2])),
            ...(shipMatch[3] ? [makeSpanSlot(text, "mode", shipMatch[3])] : []),
            ...(amtToken ? [makeSpanSlot(text, "amount", amtToken)] : []),
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };
  }

  // 15. Stage 7 Projects timesheet: "Log 8 hours for Arjun on Apollo ERP [on 2026-10-15]"
  const tsMatch = text.match(/^(?:please\s+)?(?:log|record)\s+(?:timesheet\s+)?(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\s+(?:for\s+)?(.+?)\s+on\s+(.+)$/i);
  if (tsMatch && permitted.has("proj.timesheet.log")) {
    const { main: projRaw, dateText } = stripOptionalDateClause(text, cleanTrailPunct(tsMatch[3]));
    return {
      commands: [
        {
          commandId: "proj.timesheet.log",
          slots: [
            makeSpanSlot(text, "hours", tsMatch[1]),
            makeSpanSlot(text, "employee", cleanTrailPunct(tsMatch[2])),
            makeSpanSlot(text, "project", projRaw),
            ...(dateText ? [makeSpanSlot(text, "date", dateText)] : []),
          ],
          stepRefs: [],
        },
      ],
      unsupported: null,
    };
  }

  return null;
}

/**
 * DA-C02 / GT-DA-11: Validate model-supplied IntentFrame strictly against registered
 * permitted commands, declared slot definitions, and source text character spans.
 */
export function verifyIntentFrame(
  rawFrame: unknown,
  sourceText: string,
  permittedCommands: CommandDefinition[],
): { frame: IntentFrame; contractBreaches: number } {
  let contractBreaches = 0;
  const permittedMap = new Map(permittedCommands.map((c) => [c.id, c]));

  const obj = rawFrame && typeof rawFrame === "object" ? (rawFrame as Record<string, unknown>) : {};
  const rawCommands = Array.isArray(obj.commands) ? obj.commands : [];
  const rawUnsupported = typeof obj.unsupported === "string" ? obj.unsupported : null;
  let unsupported = rawUnsupported;

  const cleanCommands: IntentFrameCommand[] = [];

  for (const item of rawCommands) {
    if (!item || typeof item !== "object") {
      contractBreaches += 1;
      continue;
    }
    const c = item as Record<string, unknown>;
    const commandId = typeof c.commandId === "string" ? c.commandId.trim() : "";
    const def = permittedMap.get(commandId);
    if (!def) {
      contractBreaches += 1;
      unsupported = unsupported ?? (commandId ? `Command "${commandId}" is unsupported or not permitted.` : "Unsupported command.");
      continue;
    }

    const declaredSlots = new Set(def.slots.map((s) => s.name));
    const cleanSlots: IntentFrameSlot[] = [];
    const rawSlots = Array.isArray(c.slots) ? c.slots : [];

    // Also penalize extra unrequested top-level keys invented by the model (e.g. taxRate, accountIds)
    for (const k of Object.keys(c)) {
      if (!["commandId", "slots", "stepRefs"].includes(k)) {
        contractBreaches += 1;
      }
    }

    for (const rs of rawSlots) {
      if (!rs || typeof rs !== "object") {
        contractBreaches += 1;
        continue;
      }
      const sObj = rs as Record<string, unknown>;
      const sName = typeof sObj.name === "string" ? sObj.name.trim() : "";
      const sNorm = sName.toLowerCase();

      // Reject forbidden ID / tax / GL fields or slots undeclared on this command
      if (FORBIDDEN_MODEL_SLOT_NAMES.has(sNorm) || !declaredSlots.has(sName)) {
        contractBreaches += 1;
        continue;
      }

      const rawText = typeof sObj.text === "string" ? sObj.text : null;
      if (rawText === null) {
        cleanSlots.push({ name: sName, text: null, start: null, end: null });
        continue;
      }

      const start = typeof sObj.start === "number" && Number.isInteger(sObj.start) ? sObj.start : null;
      const end = typeof sObj.end === "number" && Number.isInteger(sObj.end) ? sObj.end : null;

      // Verify exact Unicode / code-unit span anchors back into sourceText
      const spanMatches =
        start !== null &&
        end !== null &&
        start >= 0 &&
        end >= start &&
        end <= sourceText.length &&
        sourceText.slice(start, end).toLowerCase() === rawText.toLowerCase();

      if (spanMatches) {
        cleanSlots.push({ name: sName, text: sourceText.slice(start!, end!), start, end });
        continue;
      }

      // Salvage if verbatim substring appears in sourceText; otherwise strip invented hallucination (GT-DA-11)
      const found = sourceText.toLowerCase().indexOf(rawText.trim().toLowerCase());
      if (found >= 0 && rawText.trim().length > 0) {
        const matched = sourceText.slice(found, found + rawText.trim().length);
        cleanSlots.push({ name: sName, text: matched, start: found, end: found + matched.length });
      } else {
        contractBreaches += 1;
      }
    }

    const rawStepRefs = Array.isArray(c.stepRefs) ? c.stepRefs : [];
    const cleanStepRefs = rawStepRefs
      .filter((sr): sr is { slot: string; step: number; field: string } => {
        if (!sr || typeof sr !== "object") return false;
        const r = sr as Record<string, unknown>;
        return typeof r.slot === "string" && typeof r.step === "number" && typeof r.field === "string";
      })
      .map((r) => ({ slot: r.slot, step: r.step, field: r.field }));

    cleanCommands.push({ commandId, slots: cleanSlots, stepRefs: cleanStepRefs });
  }

  return {
    frame: { commands: cleanCommands, unsupported },
    contractBreaches,
  };
}

export async function understandCommand(input: {
  tenantId: string;
  text: string;
  actor: ActorScope;
  forceModel?: boolean;
}): Promise<{
  textMasked: string;
  frame: IntentFrame;
  frameSource: FrameSource;
  contractBreaches: number;
  agreement?: { ok: boolean; diffs?: string[] };
}> {
  const textMasked = redactPii(input.text.trim());
  const permitted = commandsForActor(input.actor);
  // F37: a role with no commands must not cost a model call that can only answer "unsupported".
  if (permitted.length === 0) {
    throw new CommandError("PERMISSION_FORBIDDEN", 403, "Your role has no commands available here.");
  }

  const grammarFrame = parseWithGrammar(input.text, input.actor);
  if (grammarFrame && !input.forceModel) {
    return {
      textMasked,
      frame: grammarFrame,
      frameSource: "grammar",
      contractBreaches: 0,
    };
  }

  const catalogPrompt = serializeCommandCatalogForPrompt(permitted);
  let modelOutput: unknown;
  try {
    const llmRes = await llm.run({
      tier: "fast",
      tenantId: input.tenantId,
      agentId: "aupulens",
      system: [
        "You extract structured intent_frame spans ONLY from the permitted Aupulens commands listed below.",
        "Every non-null slot must copy an exact substring of the user message with exact UTF-16 [start, end] offsets.",
        "NEVER invent GL codes, accountIds, tax rates, TDS sections, or amounts not written by the user.",
        "If the request asks for a command outside the list, set commands: [] and explain briefly in unsupported.",
        "Permitted commands:",
        catalogPrompt || "(none)",
      ].join("\n"),
      input: [{ type: "text", text: textMasked }],
      output: { name: "intent_frame", schema: INTENT_FRAME_SCHEMA },
    });
    modelOutput = llmRes.output;
  } catch (err) {
    console.warn("[commands/understand] llm.run fallback:", err instanceof Error ? err.message : String(err));
    const keywordFrame = parseKeywordFallback(input.text, new Set(permitted.map((c) => c.id)));
    if (keywordFrame) {
      return {
        textMasked,
        frame: keywordFrame,
        frameSource: "rules", // F39 #14: the model failed; this frame came from keyword rules
        contractBreaches: 0,
      };
    }
    return {
      textMasked,
      frame: {
        commands: [],
        unsupported: "Which action would you like to perform for this request?",
      },
      frameSource: "rules",
      contractBreaches: 0,
    };
  }

  const verified = verifyIntentFrame(modelOutput, input.text, permitted);

  // Dual check agreement when grammar also produced a candidate
  let agreement: { ok: boolean; diffs?: string[] } | undefined;
  if (grammarFrame && verified.frame.commands.length > 0) {
    const gId = grammarFrame.commands[0]?.commandId;
    const mId = verified.frame.commands[0]?.commandId;
    agreement = gId === mId ? { ok: true } : { ok: false, diffs: [`commandId: ${gId} vs ${mId}`] };
  }

  return {
    textMasked,
    frame: verified.frame,
    frameSource: "model",
    contractBreaches: verified.contractBreaches,
    ...(agreement ? { agreement } : {}),
  };
}

/** Where a frame came from: phrase grammar, the model, or keyword rules when the model call failed. */
export type FrameSource = "grammar" | "model" | "rules";

const COMMAND_PLAIN_LABELS: Record<string, string> = {
  "fin.payment.make": "Make a payment",
  "fin.receipt.record": "Record a customer receipt",
  "fin.transfer.bank": "Transfer between bank accounts",
  "fin.accrual.create": "Record an expense accrual",
  "fin.journal.reclass": "Record a journal adjustment / write-off",
  "admin.access.grant": "Grant user access",
  "ask.statement": "Ask about financial statements",
  "ask.kpi": "Check a financial KPI",
  "ask.search": "Search transactions",
  "sales.quote.create": "Create a sales quote",
  "proc.requisition.create": "Create a purchase requisition",
  "inv.stock.transfer": "Transfer or write off stock",
  "mfg.order.create": "Create a production order",
  "hr.leave.decide": "Approve or reject leave",
  "crm.case.create": "Create a support case",
  "log.shipment.create": "Create a shipment",
  "proj.timesheet.log": "Log timesheet hours",
};

const COMMAND_SYNONYMS: Record<string, string[]> = {
  "fin.payment.make": ["pay", "paid", "payment", "vendor", "supplier", "bill", "rent", "settle", "payout"],
  "fin.receipt.record": ["receive", "received", "receipt", "customer", "client", "collect", "collection"],
  "fin.transfer.bank": ["transfer", "contra", "move", "bank", "cash", "deposit", "withdraw"],
  "fin.accrual.create": ["accrue", "accrual", "provision", "pending", "expense"],
  "fin.journal.reclass": ["reclass", "reclassify", "journal", "adjust", "adjustment", "write", "off", "writeoff", "inventory", "stock", "scrap", "damage", "loss"],
  "admin.access.grant": ["grant", "permission", "access", "role", "allow"],
  "ask.statement": ["statement", "profit", "loss", "balance", "sheet", "cashflow", "expense", "revenue", "why", "increase", "decrease"],
  "ask.kpi": ["kpi", "balance", "overdue", "receivable", "payable", "cash", "today", "summary"],
  "ask.search": ["search", "find", "lookup", "transaction", "history", "show"],
  "inv.stock.transfer": ["stock", "inventory", "transfer", "write", "off", "writeoff", "scrap", "damage", "warehouse", "adjust"],
  "sales.quote.create": ["quote", "quotation", "proposal", "estimate", "sales"],
  "proc.requisition.create": ["requisition", "purchase", "buy", "order", "indent", "procure"],
  "mfg.order.create": ["manufacture", "produce", "production", "build", "work", "order", "batch"],
  "hr.leave.decide": ["leave", "approve", "reject", "pto", "time", "off", "hr"],
  "crm.case.create": ["case", "ticket", "complaint", "support", "issue", "crm"],
  "log.shipment.create": ["ship", "shipment", "dispatch", "deliver", "delivery", "courier", "logistics"],
  "proj.timesheet.log": ["timesheet", "hours", "log", "project", "work"],
};

export function commandPlainLabel(def: Pick<CommandDefinition, "id">): string {
  const mapped = COMMAND_PLAIN_LABELS[def.id];
  if (mapped) return mapped;
  return def.id
    .split(".")
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(" ");
}

/** Ranks commands for a "which action?" question using synonyms, plain label, id, and examples (0..1, best first). */
export function rankCommandsForText(text: string, defs: CommandDefinition[]): Array<{ def: CommandDefinition; score: number }> {
  const words = (t: string) => new Set(t.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2));
  const asked = words(text);
  return defs
    .map((def) => {
      const known = words(
        [commandPlainLabel(def), def.id.replace(/\./g, " "), ...(COMMAND_SYNONYMS[def.id] ?? []), ...def.examples].join(" "),
      );
      let hits = 0;
      for (const w of asked) if (known.has(w)) hits++;
      return { def, score: asked.size ? Number((hits / asked.size).toFixed(4)) : 0 };
    })
    .sort((a, b) => b.score - a.score);
}

export function scoreCommand(input: {
  frameSource: FrameSource;
  contractBreaches: number;
  resolutions: Record<string, Resolution>;
  commandId: string;
}): number {
  const def = getCommand(input.commandId);
  const base = input.frameSource === "grammar" ? 0.96 : 0.88;
  const required = (def?.slots ?? []).filter((s) => s.required);

  let minScore = 1;
  for (const spec of required) {
    const r = input.resolutions[spec.name];
    if (!r || r.status !== "resolved") {
      return 0;
    }
    const sc = typeof r.score === "number" ? r.score : 1;
    if (sc < minScore) minScore = sc;
  }

  const penalty = Math.min(0.8, input.contractBreaches * 0.25);
  return Number(Math.max(0, Math.min(1, base * minScore - penalty)).toFixed(4));
}

