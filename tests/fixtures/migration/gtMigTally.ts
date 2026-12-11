/**
 * GT-MIG-TALLY (§65, AC-MIG-04a): a sample company with 25 ledgers and 200 vouchers written the way Tally Prime
 * exports them (negative AMOUNT = debit, ISDEEMEDPOSITIVE, invoice-mode sales with ACCOUNTINGALLOCATIONS inside
 * inventory entries, bill allocations, a cancelled and an optional voucher, escaped names, CDATA). The trial
 * balance is computed here from the generator's own integer data, never by parsing the XML, and is written the
 * way Tally's TB report shows it (Indian grouping, closing debit / credit columns).
 */
import { formatMinor } from "@/lib/parse/money";

interface Ledger { name: string; parent: string; openingMinor: number; gstin?: string; state?: string }
interface Line { ledger: string; minor: number; bill?: { name: string; type: string } }
interface Voucher { type: string; date: string; number: string; party?: string; lines: Line[]; invoice?: { item: string; qty: number; salesLedger: string; minor: number }; cancelled?: boolean; optional?: boolean; narration?: string }

export const LEDGERS: Ledger[] = [
  { name: "Cash", parent: "Cash-in-Hand", openingMinor: 5_000_000 },
  { name: "HDFC Bank", parent: "Bank Accounts", openingMinor: 50_000_000 },
  { name: "Capital Account - Mr Shah", parent: "Capital Account", openingMinor: 0 },
  { name: "Shah & Sons", parent: "Sundry Debtors", openingMinor: 11_800_000, gstin: "27AAAPS1234C1Z5", state: "Maharashtra" },
  { name: "Mehta Traders", parent: "Sundry Debtors", openingMinor: 2_360_050, gstin: "24AABCM5678D1Z2", state: "Gujarat" },
  { name: "Rao <Pune> & Co.", parent: "Debtors - West", openingMinor: 0, state: "Maharashtra" },
  { name: "Gupta Suppliers", parent: "Sundry Creditors", openingMinor: -4_720_000, gstin: "07AAGCG9012E1Z8", state: "Delhi" },
  { name: "Iyer Steel", parent: "Sundry Creditors", openingMinor: 0, state: "Tamil Nadu" },
  { name: "Sales @ 18%", parent: "Sales Accounts", openingMinor: 0 },
  { name: "Sales Exempt", parent: "Sales Accounts", openingMinor: 0 },
  { name: "Purchase @ 18%", parent: "Purchase Accounts", openingMinor: 0 },
  { name: "Output CGST", parent: "Duties & Taxes", openingMinor: 0 },
  { name: "Output SGST", parent: "Duties & Taxes", openingMinor: 0 },
  { name: "Input CGST", parent: "Duties & Taxes", openingMinor: 0 },
  { name: "Input SGST", parent: "Duties & Taxes", openingMinor: 0 },
  { name: "Salary", parent: "Indirect Expenses", openingMinor: 0 },
  { name: "Rent", parent: "Indirect Expenses", openingMinor: 0 },
  { name: "Electricity", parent: "Indirect Expenses", openingMinor: 0 },
  { name: "Bank Charges", parent: "Indirect Expenses", openingMinor: 0 },
  { name: "Office Supplies", parent: "Indirect Expenses", openingMinor: 0 },
  { name: "Interest Income", parent: "Indirect Incomes", openingMinor: 0 },
  { name: "Furniture & Fixtures", parent: "Fixed Assets", openingMinor: 25_000_000 },
  { name: "Term Loan HDFC", parent: "Secured Loans", openingMinor: -30_000_000 },
  { name: "Security Deposit", parent: "Deposits (Asset)", openingMinor: 1_000_000 },
  { name: "Salary Payable", parent: "Current Liabilities", openingMinor: -1_500_000 },
];
// Tally refuses an opening trial balance that does not agree: capital takes the difference.
LEDGERS[2].openingMinor = -LEDGERS.reduce((s, l) => s + l.openingMinor, 0);

function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function buildVouchers(): Voucher[] {
  const rnd = prng(65);
  const int = (lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));
  const debtors = ["Shah & Sons", "Mehta Traders", "Rao <Pune> & Co."];
  const creditors = ["Gupta Suppliers", "Iyer Steel"];
  const expenses = ["Rent", "Electricity", "Bank Charges", "Office Supplies"];
  const out: Voucher[] = [];
  for (let i = 0; i < 200; i++) {
    const day = new Date(Date.UTC(2025, 3, 1 + Math.floor(i * 1.8)));
    const date = day.toISOString().slice(0, 10).replace(/-/g, "");
    const n = String(i + 1);
    const kind = i % 6;
    if (kind === 0) {
      const party = debtors[int(0, 2)];
      const base = int(10, 2_000) * 10_000; // whole rupees ×100 so 9% GST is exact in paise
      const tax = (base * 9) / 100;
      out.push({ type: "Sales", date, number: `S/${n}`, party, invoice: { item: i % 12 === 0 ? "Steel Rod 12mm" : "Bolt M8", qty: int(1, 500), salesLedger: "Sales @ 18%", minor: -base },
        lines: [{ ledger: party, minor: base + 2 * tax, bill: { name: `S/${n}`, type: "New Ref" } }, { ledger: "Output CGST", minor: -tax }, { ledger: "Output SGST", minor: -tax }] });
    } else if (kind === 1) {
      const party = creditors[int(0, 1)];
      const base = int(10, 1_500) * 10_000;
      const tax = (base * 9) / 100;
      out.push({ type: "Purchase", date, number: `P/${n}`, party,
        lines: [{ ledger: "Purchase @ 18%", minor: base }, { ledger: "Input CGST", minor: tax }, { ledger: "Input SGST", minor: tax }, { ledger: party, minor: -(base + 2 * tax), bill: { name: `BILL-${n}`, type: "New Ref" } }] });
    } else if (kind === 2) {
      const party = debtors[int(0, 2)];
      const amt = int(100_00, 5_00_000_00) + int(0, 99);
      out.push({ type: "Receipt", date, number: `R/${n}`, party, lines: [{ ledger: "HDFC Bank", minor: amt }, { ledger: party, minor: -amt, bill: { name: "On Account", type: "On Account" } }] });
    } else if (kind === 3) {
      const exp = expenses[int(0, 3)];
      const amt = int(50_00, 50_000_00) + int(0, 99);
      const pay = i % 4 === 3 ? "Cash" : "HDFC Bank";
      out.push({ type: "Payment", date, number: `PY/${n}`, lines: [{ ledger: exp, minor: amt }, { ledger: pay, minor: -amt }] });
    } else if (kind === 4) {
      const amt = int(10_000_00, 90_000_00);
      out.push({ type: "Journal", date, number: "", narration: i === 4 ? "Salary for April <provision> & arrears" : undefined, lines: [{ ledger: "Salary", minor: amt }, { ledger: "Salary Payable", minor: -amt }] });
    } else {
      const amt = int(1_000_00, 20_000_00);
      const flip = i % 12 === 5;
      out.push({ type: flip ? "Receipt" : "Contra", date, number: `C/${n}`, lines: flip ? [{ ledger: "HDFC Bank", minor: amt }, { ledger: "Interest Income", minor: -amt }] : [{ ledger: "Cash", minor: amt }, { ledger: "HDFC Bank", minor: -amt }] });
    }
  }
  out[100].cancelled = true;
  out[150].optional = true;
  return out;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
// Tally: negative = debit, two decimals, no grouping.
const amt = (debitPositiveMinor: number) => formatMinor(BigInt(-debitPositiveMinor), { grouping: "none" });
const deemed = (minor: number) => (minor > 0 ? "Yes" : "No");

function lineXml(tag: string, l: Line): string {
  const bill = l.bill ? `<BILLALLOCATIONS.LIST><NAME>${esc(l.bill.name)}</NAME><BILLTYPE>${l.bill.type}</BILLTYPE><AMOUNT>${amt(l.minor)}</AMOUNT></BILLALLOCATIONS.LIST>` : "";
  return `<${tag}><LEDGERNAME>${esc(l.ledger)}</LEDGERNAME><ISDEEMEDPOSITIVE>${deemed(l.minor)}</ISDEEMEDPOSITIVE><AMOUNT>${amt(l.minor)}</AMOUNT>${bill}</${tag}>\n`;
}

export function buildXml(vouchers = buildVouchers()): string {
  const msgs: string[] = [];
  const msg = (body: string) => msgs.push(`<TALLYMESSAGE xmlns:UDF="TallyUDF">\n${body}</TALLYMESSAGE>\n`);
  msg(`<GROUP NAME="Debtors - West" ACTION="Create"><PARENT>Sundry Debtors</PARENT><ISREVENUE>No</ISREVENUE><ISDEEMEDPOSITIVE>Yes</ISDEEMEDPOSITIVE></GROUP>\n`);
  msg(`<UNIT NAME="Nos" RESERVEDNAME=""><ORIGINALNAME>Numbers</ORIGINALNAME><ISSIMPLEUNIT>Yes</ISSIMPLEUNIT><DECIMALPLACES> 0</DECIMALPLACES></UNIT>\n`);
  msg(`<GODOWN NAME="Main Location"><PARENT>&#4; Primary</PARENT></GODOWN>\n`);
  msg(`<STOCKGROUP NAME="Fasteners &amp; Steel"><PARENT/></STOCKGROUP>\n`);
  for (const item of ["Bolt M8", "Steel Rod 12mm"]) {
    msg(`<STOCKITEM NAME="${item}"><PARENT>Fasteners &amp; Steel</PARENT><BASEUNITS>Nos</BASEUNITS><OPENINGBALANCE> 100 Nos</OPENINGBALANCE><OPENINGVALUE>-5000.00</OPENINGVALUE><OPENINGRATE>50.00/Nos</OPENINGRATE></STOCKITEM>\n`);
  }
  for (const t of ["Sales", "Purchase", "Receipt", "Payment", "Journal", "Contra"]) msg(`<VOUCHERTYPE NAME="${t}"><PARENT>${t}</PARENT><NUMBERINGMETHOD>Automatic</NUMBERINGMETHOD></VOUCHERTYPE>\n`);
  for (const l of LEDGERS) {
    const gst = l.gstin ? `<LEDGSTREGDETAILS.LIST><GSTREGISTRATIONTYPE>Regular</GSTREGISTRATIONTYPE><GSTIN>${l.gstin}</GSTIN></LEDGSTREGDETAILS.LIST>` : "";
    const state = l.state ? `<LEDMAILINGDETAILS.LIST><STATE>${l.state}</STATE></LEDMAILINGDETAILS.LIST>` : "";
    msg(`<LEDGER NAME="${esc(l.name)}" RESERVEDNAME=""><OLDAUDITENTRYIDS.LIST TYPE="Number"><OLDAUDITENTRYIDS>-1</OLDAUDITENTRYIDS></OLDAUDITENTRYIDS.LIST><PARENT>${esc(l.parent)}</PARENT><ISBILLWISEON>${/Debtors|Creditors|West/.test(l.parent) ? "Yes" : "No"}</ISBILLWISEON><OPENINGBALANCE>${l.openingMinor ? amt(l.openingMinor) : ""}</OPENINGBALANCE>${gst}${state}<LANGUAGENAME.LIST><NAME.LIST TYPE="String"><NAME>${esc(l.name)}</NAME></NAME.LIST></LANGUAGENAME.LIST></LEDGER>\n`);
  }
  vouchers.forEach((v, i) => {
    const head = `<DATE>${v.date}</DATE><GUID>gt-mig-tally-${i + 1}</GUID><VOUCHERTYPENAME>${v.type}</VOUCHERTYPENAME><VOUCHERNUMBER>${esc(v.number)}</VOUCHERNUMBER>${v.party ? `<PARTYLEDGERNAME>${esc(v.party)}</PARTYLEDGERNAME>` : ""}${v.narration ? `<NARRATION><![CDATA[${v.narration}]]></NARRATION>` : ""}<ISCANCELLED>${v.cancelled ? "Yes" : "No"}</ISCANCELLED><ISOPTIONAL>${v.optional ? "Yes" : "No"}</ISOPTIONAL>`;
    let body: string;
    if (v.invoice) {
      const inv = v.invoice;
      // Invoice mode: party and tax in LEDGERENTRIES.LIST, the sales ledger inside the inventory entry; Tally
      // also writes an empty ALLLEDGERENTRIES.LIST.
      body = `<ALLLEDGERENTRIES.LIST>      </ALLLEDGERENTRIES.LIST>\n${v.lines.map((l) => lineXml("LEDGERENTRIES.LIST", l)).join("")}<ALLINVENTORYENTRIES.LIST><STOCKITEMNAME>${inv.item}</STOCKITEMNAME><ISDEEMEDPOSITIVE>No</ISDEEMEDPOSITIVE><RATE>${(-inv.minor / inv.qty / 100).toFixed(2)}/Nos</RATE><AMOUNT>${amt(inv.minor)}</AMOUNT><ACTUALQTY> ${inv.qty} Nos</ACTUALQTY><BILLEDQTY> ${inv.qty} Nos</BILLEDQTY><BATCHALLOCATIONS.LIST><GODOWNNAME>Main Location</GODOWNNAME><BATCHNAME>Primary Batch</BATCHNAME><ACTUALQTY> ${inv.qty} Nos</ACTUALQTY></BATCHALLOCATIONS.LIST>${lineXml("ACCOUNTINGALLOCATIONS.LIST", { ledger: inv.salesLedger, minor: inv.minor })}</ALLINVENTORYENTRIES.LIST>\n`;
    } else {
      body = v.lines.map((l) => lineXml("ALLLEDGERENTRIES.LIST", l)).join("");
    }
    msg(`<VOUCHER REMOTEID="rid-${i + 1}" VCHTYPE="${v.type}" ACTION="Create" OBJVIEW="${v.invoice ? "Invoice Voucher View" : "Accounting Voucher View"}">\n${head}\n${body}</VOUCHER>\n`);
  });
  return `<?xml version="1.0" encoding="utf-8"?>\n<!-- GT-MIG-TALLY: Aupulens test company, FY 2025-26 -->\n<ENVELOPE>\n<HEADER><TALLYREQUEST>Import Data</TALLYREQUEST></HEADER>\n<BODY><IMPORTDATA><REQUESTDESC><REPORTNAME>All Masters</REPORTNAME><STATICVARIABLES><SVCURRENTCOMPANY>Aupulens GT &amp; Co</SVCURRENTCOMPANY></STATICVARIABLES></REQUESTDESC>\n<REQUESTDATA>\n${msgs.join("")}</REQUESTDATA></IMPORTDATA></BODY>\n</ENVELOPE>\n`;
}

/** Tally's TB report for the same company: one row per ledger with a non-zero closing balance. */
export function tallyTrialBalance(vouchers = buildVouchers()): Array<{ ledger: string; closingDebit: string; closingCredit: string }> {
  const bal = new Map(LEDGERS.map((l) => [l.name, l.openingMinor]));
  for (const v of vouchers) {
    if (v.cancelled || v.optional) continue;
    const lines = v.invoice ? [...v.lines, { ledger: v.invoice.salesLedger, minor: v.invoice.minor }] : v.lines;
    for (const l of lines) bal.set(l.ledger, (bal.get(l.ledger) ?? 0) + l.minor);
  }
  return [...bal]
    .filter(([, m]) => m !== 0)
    .map(([ledger, m]) => ({ ledger, closingDebit: m > 0 ? formatMinor(BigInt(m)) : "", closingCredit: m < 0 ? formatMinor(BigInt(-m)) : "" }));
}
