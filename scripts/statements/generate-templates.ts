/**
 * §62.1 / D17(1): refresh `packs/in/templates/*.json` LEAF `classes` from the class registry's
 * TEMPLATE_LEAVES. Files only; no database. `npx tsx scripts/statements/generate-templates.ts`
 * (`tests/statements/templates.test.ts` fails while a file is out of date).
 */
import fs from "node:fs";
import { listTemplates, withRegistryClasses } from "@/lib/accounting/statements/templates";

for (const t of listTemplates()) {
  const file = `packs/in/templates/${t.templateId}.json`;
  fs.writeFileSync(file, JSON.stringify(withRegistryClasses(t), null, 1) + "\n");
  console.log(`wrote ${file}`);
}
