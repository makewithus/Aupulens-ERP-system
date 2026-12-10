/**
 * INT-10 PDF statements through Azure Document Intelligence (prebuilt-layout REST, §64.5): tables become rows and
 * key-value pairs ("Opening Balance" → amount) become two-cell rows, then the bank templates read them like a CSV.
 * Without AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT/_KEY a PDF is refused (422); tests pass their own `PdfRows`.
 */
import { StatementError } from "./normalize";

export type PdfRows = (pdf: Buffer) => Promise<string[][]>;
type Layout = { tables?: Array<{ rowCount: number; columnCount: number; cells: Array<{ rowIndex: number; columnIndex: number; content: string }> }>; keyValuePairs?: Array<{ key?: { content: string }; value?: { content: string } }> };

export function layoutRows(r: Layout): string[][] {
  const kv = (r.keyValuePairs ?? []).map((p) => [p.key?.content ?? "", p.value?.content ?? ""]);
  const tables = (r.tables ?? []).flatMap((t) => {
    const grid = Array.from({ length: t.rowCount }, () => Array<string>(t.columnCount).fill(""));
    for (const c of t.cells) grid[c.rowIndex][c.columnIndex] = c.content;
    return grid;
  });
  return [...kv, ...tables];
}

export const documentIntelligenceRows: PdfRows = async (pdf) => {
  const endpoint = process.env.AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT;
  const key = process.env.AZURE_DOCUMENT_INTELLIGENCE_KEY;
  if (!endpoint || !key) throw new StatementError("PDF statements need Azure Document Intelligence, which is not set up; upload the bank's CSV, XLS or MT940 export instead.");
  const start = await fetch(`${endpoint.replace(/\/$/, "")}/documentintelligence/documentModels/prebuilt-layout:analyze?api-version=2024-11-30&features=keyValuePairs`, {
    method: "POST", headers: { "Ocp-Apim-Subscription-Key": key, "Content-Type": "application/pdf" }, body: new Uint8Array(pdf),
  });
  const op = start.headers.get("operation-location");
  if (start.status !== 202 || !op) throw new Error(`Document Intelligence refused the file (${start.status}).`);
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const res = (await (await fetch(op, { headers: { "Ocp-Apim-Subscription-Key": key } })).json()) as { status: string; analyzeResult?: Layout };
    if (res.status === "succeeded") return layoutRows(res.analyzeResult ?? {});
    if (res.status === "failed") throw new StatementError("Document Intelligence could not read this PDF.");
  }
  throw new Error("Document Intelligence did not finish within 2 minutes.");
};
