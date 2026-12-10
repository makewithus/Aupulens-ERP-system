/** INT-10 (PRD §64.5, AC-INT-10a): bank statement templates, MT940, XLS and PDF rows, and the balance invariant. */
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { loadFixtures } from "@/lib/connect/harness";
import { readStatementText, StatementError, utrOf } from "@/lib/connect/connectors/bank_statement/normalize";
import { layoutRows } from "@/lib/connect/connectors/bank_statement/pdf";
import { readStatementFile } from "@/lib/connect/fileIngest";

const sample = (file: string) => String(loadFixtures("bank_statement").find((f) => f.file === file)!.delivery.body);

describe("INT-10 bank statements", () => {
  it.each([
    ["hdfc-csv.json", "hdfc", 10000000, 16562230, 3],
    ["icici-csv.json", "icici", 2500000, 1650000, 2],
    ["sbi-csv.json", "sbi", 50000000, 51500000, 2],
    ["mt940.json", "mt940", 10000000, 21562230, 2],
  ])("AC-INT-10a: %s parses with opening + lines = closing", (file, format, opening, closing, n) => {
    const s = readStatementText(sample(file));
    expect(s).toMatchObject({ format, currency: "INR", openingMinor: opening, closingMinor: closing });
    expect(s.lines).toHaveLength(n);
    expect(s.openingMinor + s.lines.reduce((a, l) => a + l.amountMinor, 0)).toBe(s.closingMinor);
  });

  it("AC-INT-10a: an unbalanced statement is rejected (closing or a running balance off by one paisa)", () => {
    expect(() => readStatementText(sample("hdfc-csv.json").replace(/"1,65,622\.30",\n?$/, '"1,65,622.31",\n'))).toThrow(/not the closing balance/);
    expect(() => readStatementText(sample("icici-csv.json").replace('"26,500.00"', '"26,500.01"'))).toThrow(StatementError);
    expect(() => readStatementText(sample("mt940.json").replace(":62F:C251213INR215622,30", ":62F:C251213INR215622,31"))).toThrow(StatementError);
  });

  it("a statement without its opening or closing balance is rejected, as is an unknown layout", () => {
    expect(() => readStatementText(sample("icici-csv.json").replace(/^Opening Balance.*\n/m, ""))).toThrow(/no opening or closing balance/);
    expect(() => readStatementText(sample("mt940.json").replace(/^:62F:.*\n/m, ""))).toThrow(/:62F:/);
    expect(() => readStatementText("a,b,c\n1,2,3\n")).toThrow(/No HDFC, ICICI or SBI statement header/);
  });

  it("reads lines newest first, and refuses a line with both or neither of withdrawal and deposit", () => {
    const icici = sample("icici-csv.json");
    const [l1, l2] = icici.split("\n").filter((l) => /^\d,/.test(l));
    const s = readStatementText(icici.replace(`${l1}\n${l2}`, `${l2}\n${l1}`));
    expect(s.lines.map((l) => l.date)).toEqual(["2025-12-01", "2025-12-03"]);
    expect(() => readStatementText(icici.replace('0.00,"1,500.00"', '"1.00","1,500.00"'))).toThrow(/exactly one of withdrawal and deposit/);
  });

  it("UTR: NEFT/RTGS references from reference or narration, numeric ones from the reference only, never an IFSC", () => {
    expect(utrOf("", "NEFT CR-HDFC0000001-RAZORPAY-HDFCR52025121012345")).toBe("HDFCR52025121012345");
    expect(utrOf("534012345678", "IMPS")).toBe("534012345678");
    expect(utrOf("", "IMPS 534012345678")).toBeNull();
    expect(utrOf("0000000000000000", "SBIN0001234")).toBeNull();
  });

  it("XLS: a workbook with typed date cells reads through the same template", async () => {
    const rows: unknown[][] = sample("icici-csv.json").trim().split("\n").map((l) => l.match(/("[^"]*"|[^,]*)(,|$)/g)!.map((c) => c.replace(/,$/, "").replace(/^"|"$/g, "")));
    rows[3][2] = new Date(Date.UTC(2025, 11, 1));
    const ws = XLSX.utils.aoa_to_sheet(rows, { cellDates: true, dateNF: "m/d/yy" });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
    const s = await readStatementFile(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }), "icici.xlsx");
    expect(s).toMatchObject({ format: "icici", openingMinor: 2500000, closingMinor: 1650000 });
    expect(s.lines[0].date).toBe("2025-12-01");
  });

  it("PDF: Document Intelligence tables and key-value pairs feed the template; without it a PDF is refused", async () => {
    const analyze = {
      keyValuePairs: [{ key: { content: "Opening Balance" }, value: { content: "5,00,000.00 CR" } }, { key: { content: "Closing Balance" }, value: { content: "5,15,000.00 CR" } }],
      tables: [{ rowCount: 3, columnCount: 7, cells: [
        ...["Txn Date", "Value Date", "Description", "Ref No./Cheque No.", "Debit", "Credit", "Balance"].map((content, c) => ({ rowIndex: 0, columnIndex: c, content })),
        ...["1 Dec 2025", "1 Dec 2025", "NEFT*SBINR52025120100001", "", "", "20,000.00", "5,20,000.00 CR"].map((content, c) => ({ rowIndex: 1, columnIndex: c, content })),
        ...["5 Dec 2025", "5 Dec 2025", "IMPS", "", "5,000.00", "", "5,15,000.00 CR"].map((content, c) => ({ rowIndex: 2, columnIndex: c, content })),
      ] }],
    };
    const s = await readStatementFile(Buffer.from("%PDF"), "sbi.pdf", async () => layoutRows(analyze));
    expect(s).toMatchObject({ format: "sbi", openingMinor: 50000000, closingMinor: 51500000 });
    delete process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
    await expect(readStatementFile(Buffer.from("%PDF"), "x.pdf")).rejects.toThrow(/Document Intelligence/);
  });
});
