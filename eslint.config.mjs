import { defineConfig, globalIgnores } from "eslint/config";
import { FlatCompat } from "@eslint/eslintrc";
import { fileURLToPath } from "node:url";

const VENDOR_LLM_MSG = "PLT-13: import vendor LLM SDKs only in lib/llm/adapters/*; call llm.run()/llm.embed() from @/lib/llm.";

const compat = new FlatCompat({
  baseDirectory: fileURLToPath(new URL(".", import.meta.url)),
});

// ACC-05 (PRD §66.3) / LED-03: one posting & immutable ledger path. Journals are created, changed,
// reversed, and draft-deleted only through lib/accounting/, which runs the posting guard and H-12.
const JOURNAL_WRITE_BAN = {
  selector:
    "CallExpression[callee.object.name='JournalEntry'][callee.property.name=/^(create|insertMany|updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate|replaceOne|bulkWrite|deleteOne|deleteMany|findOneAndDelete|findByIdAndDelete)$/]",
  message: "Write, reverse, or draft-delete journals through lib/accounting/posting.ts or postEvent.ts only.",
};
// ACC-08 (PRD §66.4, AT-21): posting code asks for an account role, never an account code.
const ACCOUNT_CODE_BAN = {
  // 4-digit legacy codes, 6-digit §67 codes, feature-chart "Payroll-NNN" codes ([0-9] avoids escaping in a selector).
  selector: "Literal[value=/^([0-9][0-9][0-9][0-9]|[0-9][0-9][0-9][0-9][0-9][0-9]|Payroll-[0-9][0-9][0-9])$/]",
  message: "No account code literals in posting code: use getRoleAccount(tenantId, role) from lib/accounting/accountRoles.ts.",
};
// LOC-01 / AC-CP-02 (PRD §62.4, CP-P1): finance modules read country behaviour via getPack(), never country literals.
const COUNTRY_BRANCH_BAN = {
  selector:
    "BinaryExpression[operator=/^(===|!==|==|!=)$/]:matches([left.value=/^(IN|US|India|United States|USA)$/],[right.value=/^(IN|US|India|United States|USA)$/]), SwitchCase[test.value=/^(IN|US|India|United States|USA)$/]",
  message: "No country code branches outside lib/country-packs/: use getPack(tenantId, entityId) (CP-P1).",
};
// PLT-07 (CM03 pp. 9, 34): kernelized routes mutate document state only through lib/kernel/ transition().
const KERNEL_STATUS_WRITE_BAN = [
  {
    selector:
      "CallExpression[callee.property.name=/^(updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate|replaceOne|bulkWrite)$/] Property[computed=false][key.name=/^(status|state|moveStatus|productionStatus)$/]",
    message: "Direct DB status/state write is forbidden outside lib/kernel/. Use transition() or POST /api/v2/docs/:type/:id/actions/:action (PLT-07).",
  },
  {
    selector:
      "AssignmentExpression[left.type='MemberExpression'][left.property.name=/^(status|state|moveStatus|productionStatus)$/]",
    message: "Direct status/state assignment is forbidden outside lib/kernel/. Use transition() or POST /api/v2/docs/:type/:id/actions/:action (PLT-07).",
  },
];
// Posting code outside lib/accounting/ (lib/accounting/** itself is covered below).
const POSTING_FILES_OUTSIDE_LIB_ACCOUNTING = [
  "app/api/finance/bills/**/*.ts",
  "app/api/finance/expenses/**/*.ts",
  "app/api/hr/payroll/**/*.ts",
  "app/api/admin/fix-accounting/**/*.ts",
  "app/api/inventory/stock-moves/**/*.ts",
  "lib/aiRuntime/inventory/**/*.ts",
  "lib/ai/erpAssistant.ts",
];

const eslintConfig = defineConfig([
  ...compat.extends("next/core-web-vitals", "next/typescript"),
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    ".next-*/**", // Supported NEXT_DIST_DIR build artifacts, not application source.
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
  {
    files: ["app/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"],
    ignores: ["lib/accounting/**"],
    rules: { "no-restricted-syntax": ["error", JOURNAL_WRITE_BAN] },
  },
  {
    // A later block replaces the rule's options, so these files carry both bans.
    files: POSTING_FILES_OUTSIDE_LIB_ACCOUNTING,
    rules: { "no-restricted-syntax": ["error", JOURNAL_WRITE_BAN, ACCOUNT_CODE_BAN, COUNTRY_BRANCH_BAN] },
  },
  {
    files: ["app/api/finance/**/*.ts", "app/api/tax/**/*.ts", "app/api/v1/**/*.ts", "lib/tax/**/*.ts"],
    ignores: ["app/api/finance/bills/**", "app/api/finance/expenses/**", "app/api/admin/fix-accounting/**"],
    rules: { "no-restricted-syntax": ["error", JOURNAL_WRITE_BAN, COUNTRY_BRANCH_BAN] },
  },
  {
    files: ["lib/accounting/**/*.ts"],
    // Where account codes legitimately live: the old seeders, the class registry and code-block rules, the
    // role table's transitional legacy lookups, and pack-chart loading.
    ignores: [
      "lib/accounting/coa-seeder.ts",
      "lib/accounting/coa-feature-seeder.ts",
      "lib/accounting/classes/**",
      "lib/accounting/accountLifecycle.ts",
      "lib/accounting/accountRoles.ts",
      "lib/accounting/startingChart.ts",
    ],
    rules: { "no-restricted-syntax": ["error", ACCOUNT_CODE_BAN, COUNTRY_BRANCH_BAN] },
  },
  {
    files: [
      "lib/accounting/coa-seeder.ts",
      "lib/accounting/coa-feature-seeder.ts",
      "lib/accounting/classes/**",
      "lib/accounting/accountLifecycle.ts",
      "lib/accounting/accountRoles.ts",
      "lib/accounting/startingChart.ts",
    ],
    rules: { "no-restricted-syntax": ["error", COUNTRY_BRANCH_BAN] },
  },
  {
    // PLT-13 (Cross-module 03 p. 12): vendor LLM SDKs only inside lib/llm/adapters/; everything else calls lib/llm.
    files: ["**/*.{ts,tsx,js,mjs}"],
    ignores: ["lib/llm/adapters/**"],
    rules: {
      "no-restricted-imports": ["error", {
        paths: ["openai", "@azure/openai", "@anthropic-ai/sdk"].map((name) => ({ name, message: VENDOR_LLM_MSG })),
        patterns: [{ group: ["openai/*", "@azure/openai/*", "@anthropic-ai/sdk/*"], message: VENDOR_LLM_MSG }],
      }],
    },
  },
  {
    // INT-01 / AC-INT-01b (PRD §64.4): a connector's normalize is pure: no models, no database, no network.
    files: ["lib/connect/connectors/*/normalize.ts", "lib/connect/canonical.ts"],
    rules: {
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["@/models/**", "**/models/**", "@/lib/db", "@/lib/db/**", "mongoose", "mongodb", "@/lib/accounting/**", "node:http", "node:https", "http", "https", "node:net", "net", "axios", "node-fetch", "undici", "node:fs", "fs", "openai/*", "@azure/openai/*", "@anthropic-ai/sdk/*"],
          message: "normalize is pure (AC-INT-01b): no models, database, posting engine, files or network. The Connect runtime does I/O.",
        }],
      }],
      "no-restricted-globals": ["error",
        { name: "fetch", message: "normalize is pure (AC-INT-01b): no network calls." },
        { name: "XMLHttpRequest", message: "normalize is pure (AC-INT-01b): no network calls." },
        { name: "WebSocket", message: "normalize is pure (AC-INT-01b): no network calls." },
      ],
    },
  },
  {
    // PLT-07: kernelized endpoints must route state changes through lib/kernel/ rather than mutating status directly.
    // Note: Next.js `[id]` segments must be matched with `*` because `[id]` is a glob character class.
    files: ["app/api/v2/docs/**/*.ts", "app/api/projects/*/route.ts"],
    rules: { "no-restricted-syntax": ["error", JOURNAL_WRITE_BAN, ...KERNEL_STATUS_WRITE_BAN] },
  },
  {
    files: ["app/api/finance/purchase-orders/*/route.ts"],
    rules: { "no-restricted-syntax": ["error", JOURNAL_WRITE_BAN, COUNTRY_BRANCH_BAN, ...KERNEL_STATUS_WRITE_BAN] },
  },
  {
    files: ["electron/**/*.js"],
    rules: {
      "@typescript-eslint/no-require-imports": "off",
    },
  },
  {
    rules: {
      // Disable TypeScript-specific rules to allow deployment with type errors
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": "off",
      "@typescript-eslint/ban-types": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
      "@typescript-eslint/no-empty-function": "off",
      
      // Disable other strict rules
      "prefer-const": "off",
      "no-unused-vars": "off",
      "no-console": "off",
      "react-hooks/exhaustive-deps": "off",
      
      // Keep Next.js specific rules but as warnings
      "@next/next/no-html-link-for-pages": "warn",
      "@next/next/no-img-element": "warn",
    }
  }
]);

export default eslintConfig;
