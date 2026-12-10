import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/ai/tenantAi", () => ({ resolveTenantAiSettings: vi.fn(), callClaudeForTenant: vi.fn() }));
import { deterministicMigrationRepair } from "@/lib/migration/aiFix";

// MIG-01 audit (2026-12-10): auto-repair must never rewrite a date. A valid DD/MM/YYYY
// value rewritten to ISO failed revalidation against the batch's declared format.
describe("deterministicMigrationRepair dates", () => {
  const mapping = { number: "Invoice No", customerName: "Customer", invoiceDate: "Date", dueDate: "Due" };

  it("keeps a declared-format date exactly as uploaded", () => {
    const source = { "Invoice No": "INV-1", Customer: "Acme", Date: "05/03/2026", Due: "04/04/2026" };
    const repaired = deterministicMigrationRepair("salesInvoice", source, mapping);
    expect(repaired.Date).toBe("05/03/2026");
    expect(repaired.Due).toBe("04/04/2026");
  });

  it("leaves an unparseable date for the user", () => {
    const source = { "Invoice No": "INV-2", Customer: "Acme", Date: "31/02/2026" };
    expect(deterministicMigrationRepair("salesInvoice", source, mapping).Date).toBe("31/02/2026");
  });
});
