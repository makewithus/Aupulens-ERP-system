/** §61.14 COR-24: only an IRN the tax portal returned counts. Older builds stored made-up ones; these tell them apart without rewriting stored rows. */
export const STUB_IRN = /^STUB-/;

export const isStubIrn = (irn: unknown) => STUB_IRN.test(String(irn ?? ""));

type StoredEinvoice = { status?: string; irn?: string; ewbNo?: string; signedQrCode?: string } | null | undefined;

const isTest = (e: StoredEinvoice) => e?.status === "test" || isStubIrn(e?.irn) || String(e?.signedQrCode ?? "").startsWith("SANDBOX.");

/** The invoice carries an IRN registered with the portal and still in force. */
export const hasRegisteredIrn = (e: StoredEinvoice) => Boolean(e?.irn) && e?.status === "generated" && !isTest(e);

/** The invoice carries an e-way bill number from the portal. */
export const hasRegisteredEwayBill = (e: StoredEinvoice) => Boolean(e?.ewbNo) && !isTest(e);
