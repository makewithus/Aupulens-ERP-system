import { FINANCE_PERMISSIONS, hasPermission, type FinancePermission } from "@/lib/platform/access/permissions";
import { CommandError } from "./errors";
import type { CommandDefinition, CommandModule, DraftResult, ResolvedCommand } from "./types";

const COMMAND_ROLE_PERMISSIONS: Record<string, readonly string[]> = {
  "master-admin": [
    "finance.read",
    "finance.journal.post",
    "finance.payment.release",
    "admin.access.grant",
    "sales.write",
    "procurement.write",
    "inventory.write",
    "manufacturing.write",
    "hr.approve",
    "crm.write",
    "logistics.write",
    "projects.write",
  ],
  admin: [
    "finance.read",
    "finance.journal.post",
    "finance.payment.release",
    "admin.access.grant",
    "sales.write",
    "procurement.write",
    "inventory.write",
    "manufacturing.write",
    "hr.approve",
    "crm.write",
    "logistics.write",
    "projects.write",
  ],
  finance: ["finance.read", "finance.journal.post", "finance.payment.release"],
  accountant: ["finance.read", "finance.journal.post", "finance.payment.release"],
  sales: ["sales.write"],
  procurement: ["procurement.write"],
  purchase: ["procurement.write"],
  inventory: ["inventory.write"],
  manufacturing: ["manufacturing.write"],
  hr: ["hr.approve"],
  crm: ["crm.write"],
  logistics: ["logistics.write"],
  project: ["projects.write"],
  projects: ["projects.write"],
};

export function hasCommandPermission(actor: ActorScope, permission: string): boolean {
  const role = String(actor.role ?? "").toLowerCase();
  if ((FINANCE_PERMISSIONS as readonly string[]).includes(permission)) {
    return hasPermission({ role, permissions: actor.permissions }, permission as FinancePermission);
  }
  const extra = Array.isArray(actor.permissions) ? actor.permissions.map(String) : [];
  if (extra.includes(permission)) return true;
  return (COMMAND_ROLE_PERMISSIONS[role] ?? []).includes(permission);
}

/**
 * PRD §70 / FTG §70 DAA-01: Typed command catalogue + actor-filtered permission view.
 * Track B launches Finance (`fin.*`), Admin (`admin.access.grant`), and Ask (`ask.*`).
 * Stage 7 modules (`sales`, `procurement`, `inventory`, `manufacturing`, `hr`, `crm`, `projects`)
 * stay excluded until their Stage 7 rebuild waves register real builders.
 */

const REGISTRY = new Map<string, CommandDefinition>();

function defaultStubBuild(defId: string): CommandDefinition["build"] {
  return (resolved: ResolvedCommand): DraftResult => ({
    draft: { commandId: defId, resolved: Object.fromEntries(Object.entries(resolved.slots).map(([k, v]) => [k, v.label ?? v.value ?? null])) },
    checks: [],
    subject: { type: defId, id: "pending", label: defId },
  });
}

export function registerCommand(def: CommandDefinition): void {
  REGISTRY.set(def.id, def);
}

export function getCommand(commandId: string): CommandDefinition | undefined {
  return REGISTRY.get(commandId);
}

export function listAllCommands(): CommandDefinition[] {
  return Array.from(REGISTRY.values());
}

export function clearRegistryForTests(): void {
  REGISTRY.clear();
  registerLaunchCommands();
}

export interface ActorScope {
  id?: string;
  role?: string;
  permissions?: unknown;
  enabledModules?: string[];
}

function actorCanInvoke(actor: ActorScope, def: CommandDefinition): boolean {
  const role = String(actor.role ?? "").toLowerCase();
  const isAdmin = role === "admin" || role === "master-admin";

  if (!isModuleLaunchEnabled(def.module)) {
    const modKey = def.module === "projects" ? "project" : def.module;
    const enabled = actor.enabledModules;
    if (!enabled || (!enabled.includes(modKey) && !enabled.includes(def.module))) {
      return false;
    }
  } else if (actor.enabledModules && !isAdmin && def.module !== "ask") {
    const modKey = def.module === "projects" ? "project" : def.module;
    if (modKey !== "admin" && !actor.enabledModules.includes(modKey)) {
      return false;
    }
  }

  return hasCommandPermission(actor, def.permission);
}

/** F33: every action on an existing run needs the permission of the command it holds. */
export function assertCanUseRun(
  actor: ActorScope,
  run: { frame?: { commands?: Array<{ commandId: string }> } },
): CommandDefinition {
  const commandId = run.frame?.commands?.[0]?.commandId;
  const def = commandId ? getCommand(commandId) : undefined;
  if (!def) throw new CommandError("COMMAND_UNKNOWN", 404, `Unknown command "${commandId ?? "none"}".`);
  // F39 #6: a Stage 7 module switched off for the tenant (kernel.<module>.enabled) closes its runs too, for everyone.
  if (!isModuleLaunchEnabled(def.module)) {
    const enabled = actor.enabledModules ?? [];
    const modKey = def.module === "projects" ? "project" : def.module;
    if (!enabled.includes(def.module) && !enabled.includes(modKey)) {
      throw new CommandError("MODULE_DISABLED", 403, `The ${def.module} module is not enabled for this workspace.`);
    }
  }
  if (!hasCommandPermission(actor, def.permission)) {
    throw new CommandError("PERMISSION_FORBIDDEN", 403, `Missing permission "${def.permission}".`);
  }
  return def;
}

/** DAA-01: Permission & entitlement filtered view passed to parser/UI (`commandsForActor`). */
export function commandsForActor(actor: ActorScope): CommandDefinition[] {
  return Array.from(REGISTRY.values()).filter((def) => actorCanInvoke(actor, def));
}

export function isModuleLaunchEnabled(module: CommandModule): boolean {
  return module === "finance" || module === "admin" || module === "ask";
}

/** Prompt-compact summary serialized into the `understand` model call for permitted commands only. */
export function serializeCommandCatalogForPrompt(cmds: CommandDefinition[]): string {
  return cmds
    .map((c) => {
      const slotDesc = c.slots.map((s) => `${s.name}:${s.type}${s.required ? "*" : ""}`).join(", ");
      return `- ${c.id} [${c.kind}] (${slotDesc}) — e.g. "${c.examples[0] ?? c.id}"`;
    })
    .join("\n");
}

export const LAUNCH_COMMANDS_METADATA: CommandDefinition[] = [
  {
    id: "fin.payment.make",
    module: "finance",
    kind: "write",
    version: 1,
    permission: "finance.payment.release",
    sensitivity: "sensitive",
    undoClass: "U1",
    confidenceThreshold: 0.78,
    formHref: "/finance/accounting/payables",
    examples: ["Paid ₹60,000 rent to Sharma from HDFC"],
    slots: [
      { name: "amount", type: "money", required: true, description: "Payment gross amount" },
      { name: "party", type: "party", required: true, description: "Payee vendor/landlord", filter: { partyRole: "vendor" } },
      { name: "account", type: "account", required: false, description: "Expense account", filter: { disallowControl: true } },
      { name: "bank", type: "bank_account", required: true, description: "Payment bank or cash account", filter: { bankOnly: true } },
      { name: "date", type: "date", required: false, description: "Payment date (defaults to today)" },
      { name: "tax", type: "tax_words", required: false, description: "Optional explicit GST/TDS hint" },
      { name: "memo", type: "text", required: false, description: "Payment narration" },
      { name: "settlement", type: "selector", required: false, description: "Which open document this settles (asked, never guessed)" },
    ],
    build: defaultStubBuild("fin.payment.make"),
  },
  {
    id: "fin.receipt.record",
    module: "finance",
    kind: "write",
    version: 1,
    permission: "finance.payment.release",
    sensitivity: "routine",
    undoClass: "U1",
    confidenceThreshold: 0.78,
    formHref: "/finance/accounting/receivables",
    examples: ["Received ₹1,50,000 from Acme Traders into HDFC"],
    slots: [
      { name: "amount", type: "money", required: true, description: "Receipt amount" },
      { name: "party", type: "party", required: true, description: "Customer", filter: { partyRole: "customer" } },
      { name: "bank", type: "bank_account", required: true, description: "Deposit bank or cash account", filter: { bankOnly: true } },
      { name: "date", type: "date", required: false, description: "Receipt date (defaults to today)" },
      { name: "tax", type: "tax_words", required: false, description: "Optional TDS deducted by customer" },
      { name: "memo", type: "text", required: false, description: "Receipt narration" },
      { name: "settlement", type: "selector", required: false, description: "Which open document this settles (asked, never guessed)" },
    ],
    build: defaultStubBuild("fin.receipt.record"),
  },
  {
    id: "fin.transfer.bank",
    module: "finance",
    kind: "write",
    version: 1,
    permission: "finance.journal.post",
    sensitivity: "routine",
    undoClass: "U1",
    confidenceThreshold: 0.82,
    formHref: "/finance/accounting/banking",
    examples: ["Transfer ₹2,00,000 from HDFC to ICICI"],
    slots: [
      { name: "amount", type: "money", required: true, description: "Transfer amount" },
      { name: "fromBank", type: "bank_account", required: true, description: "Source bank or cash account", filter: { bankOnly: true } },
      { name: "toBank", type: "bank_account", required: true, description: "Destination bank or cash account", filter: { bankOnly: true } },
      { name: "date", type: "date", required: false, description: "Transfer date (defaults to today)" },
      { name: "memo", type: "text", required: false, description: "Contra narration" },
    ],
    build: defaultStubBuild("fin.transfer.bank"),
  },
  {
    id: "fin.accrual.create",
    module: "finance",
    kind: "write",
    version: 1,
    permission: "finance.journal.post",
    sensitivity: "routine",
    undoClass: "U1",
    confidenceThreshold: 0.78,
    formHref: "/finance/accounting/journals/new",
    examples: ["Accrue ₹45,000 audit fee expense"],
    slots: [
      { name: "amount", type: "money", required: true, description: "Accrual amount" },
      { name: "account", type: "account", required: true, description: "Expense account", filter: { disallowControl: true } },
      { name: "party", type: "party", required: false, description: "Optional vendor" },
      { name: "date", type: "date", required: false, description: "Accrual date (defaults to today)" },
      { name: "memo", type: "text", required: false, description: "Accrual narration" },
    ],
    build: defaultStubBuild("fin.accrual.create"),
  },
  {
    id: "fin.journal.reclass",
    module: "finance",
    kind: "write",
    version: 1,
    permission: "finance.journal.post",
    sensitivity: "sensitive",
    undoClass: "U1",
    confidenceThreshold: 0.82,
    formHref: "/finance/accounting/journals/new",
    examples: ["Reclassify ₹25,000 from Office Supplies to Software Subscriptions"],
    slots: [
      { name: "amount", type: "money", required: true, description: "Reclassification amount" },
      { name: "fromAccount", type: "account", required: true, description: "Original posting account", filter: { disallowControl: true } },
      { name: "toAccount", type: "account", required: true, description: "Target posting account", filter: { disallowControl: true } },
      { name: "date", type: "date", required: false, description: "Journal date (defaults to today)" },
      { name: "memo", type: "text", required: false, description: "Reclassification reason" },
    ],
    build: defaultStubBuild("fin.journal.reclass"),
  },
  {
    id: "admin.access.grant",
    module: "admin",
    kind: "write",
    version: 1,
    permission: "admin.access.grant",
    sensitivity: "sensitive",
    undoClass: "U4",
    confidenceThreshold: 0.85,
    formHref: "/admin/users",
    examples: ["Grant finance.close.override permission to Priya"],
    slots: [
      { name: "user", type: "text", required: true, description: "User name or email in workspace" },
      { name: "grantPermission", type: "selector", required: true, description: "Permission key to grant" },
    ],
    build: defaultStubBuild("admin.access.grant"),
  },
  {
    id: "ask.statement",
    module: "ask",
    kind: "read",
    version: 1,
    permission: "finance.read",
    sensitivity: "routine",
    undoClass: "U8",
    confidenceThreshold: 0.65,
    formHref: "/finance/accounting/statements/pl",
    examples: ["Why did operating expenses increase in October?"],
    slots: [
      { name: "query", type: "text", required: true, description: "Financial question" },
      { name: "period", type: "period", required: false, description: "Optional period" },
    ],
    build: defaultStubBuild("ask.statement"),
  },
  {
    id: "ask.kpi",
    module: "ask",
    kind: "read",
    version: 1,
    permission: "finance.read",
    sensitivity: "routine",
    undoClass: "U8",
    confidenceThreshold: 0.65,
    formHref: "/finance/today",
    examples: ["What is our cash balance and overdue receivables today?"],
    slots: [{ name: "query", type: "text", required: true, description: "KPI question" }],
    build: defaultStubBuild("ask.kpi"),
  },
  {
    id: "ask.search",
    module: "ask",
    kind: "read",
    version: 1,
    permission: "finance.read",
    sensitivity: "routine",
    undoClass: "U8",
    confidenceThreshold: 0.65,
    formHref: "/finance/today",
    examples: ["Search transactions with Sharma"],
    slots: [{ name: "query", type: "text", required: true, description: "Search terms" }],
    build: defaultStubBuild("ask.search"),
  },
];

export function registerLaunchCommands(): void {
  for (const def of LAUNCH_COMMANDS_METADATA) {
    if (!REGISTRY.has(def.id)) {
      REGISTRY.set(def.id, def);
    }
  }
}

registerLaunchCommands();
