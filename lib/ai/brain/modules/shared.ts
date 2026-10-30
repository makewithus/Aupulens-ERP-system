import { runCombinedSearch } from "@/lib/search/universalSearch";
import { text, readResult, type BrainModule } from "../tools";

/** Cross-module tools whose underlying code already filters by the user's role, so no module gate applies. */
export const shared: BrainModule = {
  module: "shared",
  read: {
    search: {
      spec: {
        name: "search",
        description: "Keyword search across the records this user can see (customers, leads, invoices, and more). Returns record ids and types.",
        parameters: { type: "object", properties: { term: text("What to search for") }, required: ["term"], additionalProperties: false },
      },
      async run(args, scope) {
        const { results } = await runCombinedSearch(scope.tenantId, scope.role, String(args.term ?? "").slice(0, 200));
        const found = readResult("search", results.map((r) => ({ id: r.id, type: r.type, title: r.title, subtitle: r.subtitle })));
        // Universal search covers different record types per role (e.g. no leads for the crm role), so empty is not "doesn't exist".
        if (!results.length) found.note = "Keyword search doesn't cover every record type for every role. Before saying a record doesn't exist, check the module lookups (erp_query, sales_lookup, crm_lookup).";
        return found;
      },
    },
  },
};
