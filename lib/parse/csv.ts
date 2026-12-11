/**
 * RFC 4180 CSV (quoted cells, doubled quotes, CR/LF). Pure. `CsvStream` takes text in chunks of any size and
 * returns the rows completed so far, so a file of any length is read with memory bounded by one row (MIG-03).
 */
export class CsvStream {
  private row: string[] = [];
  private cell = "";
  private quoted = false;
  private quoteSeen = false;
  private pendingCr = false;

  /** Feed the next chunk; returns the rows it completed. */
  push(text: string): string[][] {
    const rows: string[][] = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (this.pendingCr) {
        this.pendingCr = false;
        if (ch === "\n") continue;
      }
      if (this.quoteSeen) {
        this.quoteSeen = false;
        if (ch === '"') { this.cell += '"'; continue; }
        this.quoted = false;
      }
      if (this.quoted) {
        if (ch === '"') this.quoteSeen = true;
        else this.cell += ch;
      } else if (ch === '"') this.quoted = true;
      else if (ch === ",") { this.row.push(this.cell); this.cell = ""; }
      else if (ch === "\n" || ch === "\r") {
        this.pendingCr = ch === "\r";
        this.row.push(this.cell); rows.push(this.row); this.row = []; this.cell = "";
      } else this.cell += ch;
    }
    return rows;
  }

  /** The last row, when the text does not end with a newline. */
  end(): string[][] {
    if (this.quoteSeen) { this.quoteSeen = false; this.quoted = false; }
    if (!this.cell && !this.row.length) return [];
    this.row.push(this.cell);
    const last = [this.row];
    this.row = []; this.cell = "";
    return last;
  }
}

/** Whole CSV text to rows of cells. */
export function csvRows(text: string): string[][] {
  const csv = new CsvStream();
  return [...csv.push(text), ...csv.end()];
}
