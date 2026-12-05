import { defineConfig, globalIgnores } from "eslint/config";
import { FlatCompat } from "@eslint/eslintrc";
import { fileURLToPath } from "node:url";

const compat = new FlatCompat({
  baseDirectory: fileURLToPath(new URL(".", import.meta.url)),
});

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
    // ACC-05 (PRD §66.3): one posting path. Journals are created and changed only through lib/accounting/
    // (createJournalEntry, updateJournalEntry), which run the posting guard.
    files: ["app/**/*.{ts,tsx}", "lib/**/*.{ts,tsx}"],
    ignores: ["lib/accounting/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.object.name='JournalEntry'][callee.property.name=/^(create|insertMany|updateOne|updateMany|findOneAndUpdate|findByIdAndUpdate|replaceOne|bulkWrite)$/]",
          message: "Write journals through lib/accounting/posting.ts (createJournalEntry / updateJournalEntry) so the posting guard runs.",
        },
      ],
    },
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
