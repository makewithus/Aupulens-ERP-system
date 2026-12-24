import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { DOCUMENT_STATUS, VOUCHER_STATUS } from "@/lib/constants/statuses";

// Hoisted mocks
const {
  mockAuth,
  mockJournalEntryFind,
  mockJournalEntryFindOne,
  mockJournalEntryFindOneAndUpdate,
  mockJournalEntryFindOneAndDelete,
  mockJournalEntryCountDocuments,
  mockJournalEntryCreate,
  mockJournalEntryUpdateOne,
  mockAccountExists,
  mockCustomerExists,
  mockAccountFind,
  mockAccountTypeFind,
  mockAssertTransactionNotLocked,
  mockApplySemanticRulesAndClassify,
} = vi.hoisted(() => {
  return {
    mockAuth: vi.fn(),
    mockJournalEntryFind: vi.fn(),
    mockJournalEntryFindOne: vi.fn(),
    mockJournalEntryFindOneAndUpdate: vi.fn(),
    mockJournalEntryFindOneAndDelete: vi.fn(),
    mockJournalEntryCountDocuments: vi.fn(),
    mockJournalEntryCreate: vi.fn(),
    mockJournalEntryUpdateOne: vi.fn(),
    mockAccountExists: vi.fn(),
    mockCustomerExists: vi.fn(),
    mockAccountFind: vi.fn(),
    mockAccountTypeFind: vi.fn(),
    mockAssertTransactionNotLocked: vi.fn(),
    mockApplySemanticRulesAndClassify: vi.fn(),
  };
});

vi.mock("@/auth", () => ({ auth: mockAuth }));
vi.mock("@/lib/db", () => ({ default: vi.fn().mockResolvedValue(undefined) }));

vi.mock("@/models/finance/JournalEntry", () => ({
  default: {
    find: mockJournalEntryFind,
    findOne: mockJournalEntryFindOne,
    findOneAndUpdate: mockJournalEntryFindOneAndUpdate,
    findOneAndDelete: mockJournalEntryFindOneAndDelete,
    countDocuments: mockJournalEntryCountDocuments,
    create: mockJournalEntryCreate,
    updateOne: mockJournalEntryUpdateOne,
    // C-46: nextJournalEntryName skips names already taken; none are here.
    exists: () => ({ session: () => Promise.resolve(null) }),
  },
}));

// C-46: journal numbers come from the atomic Counter.
vi.mock("@/models/shared/Counter", () => ({
  default: { findOneAndUpdate: vi.fn().mockResolvedValue({ seq: 1 }) },
}));

// ACC-15: posting checks for a closed fiscal year; none is closed here.
vi.mock("@/lib/audit/chain", () => ({ appendAudit: vi.fn() }));
vi.mock("@/models/admin/Organization", () => ({
  default: {
    findOne: () => {
      const chain: Record<string, unknown> = {
        lean: async () => null,
      };
      chain.select = () => chain;
      chain.session = () => chain;
      return chain;
    },
  },
}));
vi.mock("@/models/finance/FiscalYearClose", () => ({
  default: { findOne: vi.fn(() => ({ lean: vi.fn().mockResolvedValue(null) })) },
}));

vi.mock("@/models/finance/JournalLine", () => ({
  default: {
    exists: vi.fn(() => ({ session: () => Promise.resolve(null), then: (r: any) => Promise.resolve(null).then(r) })),
    insertMany: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock("@/models/finance/LedgerBalance", () => ({
  default: {
    bulkWrite: vi.fn().mockResolvedValue({ ok: 1 }),
  },
}));

vi.mock("@/models/finance/Account", () => ({
  default: {
    exists: mockAccountExists,
    find: mockAccountFind,
    updateMany: vi.fn().mockResolvedValue({ modifiedCount: 0 }),
  },
}));

vi.mock("@/models/sales/Customer", () => ({
  default: {
    exists: mockCustomerExists,
  },
}));

vi.mock("@/models/finance/AccountType", () => ({
  default: {
    find: mockAccountTypeFind,
  },
}));

vi.mock("@/lib/accounting/transactionLock", () => ({
  assertTransactionNotLocked: mockAssertTransactionNotLocked,
  TransactionLockError: class TransactionLockError extends Error {
    constructor(msg: string) {
      super(msg);
      this.name = "TransactionLockError";
    }
  },
  TRANSACTION_LOCK_MODULE: {
    ACCOUNTANT: "accountant",
    SALES: "sales",
    PURCHASES: "purchases",
    BANKING: "banking",
  },
}));

vi.mock("@/lib/accounting/smart-rules", () => ({
  applySemanticRulesAndClassify: mockApplySemanticRulesAndClassify,
}));

vi.mock("@/lib/aiRuntime/runtime/safeEmit", () => ({
  safeEmitEvent: vi.fn().mockResolvedValue(undefined),
}));

// Route imports
import { GET as getJournals, POST as createJournal } from "@/app/api/finance/journal-entries/route";
import {
  GET as getJournalById,
  PATCH as patchJournalById,
  DELETE as deleteJournalById,
} from "@/app/api/finance/journal-entries/[id]/route";
import { POST as reverseJournal } from "@/app/api/finance/journal-entries/[id]/reverse/route";
import { PATCH as legacyPatchInvoice, DELETE as legacyDeleteInvoice } from "@/app/api/accounting/invoices/[id]/route";
import { POST as legacyFromOrder } from "@/app/api/accounting/invoices/from-order/route";
import { GET as legacyGetAccounts } from "@/app/api/accounting/accounts/route";

const tenantId = "qa-aupulens-ai";
const userId = "654321654321654321654300";
const ownAccountId = "654321654321654321654311";
const secondAccountId = "654321654321654321654312";
const foreignAccountId = "654321654321654321654399";

function makeSession(role = "finance", tId = tenantId) {
  return {
    user: {
      id: userId,
      email: "finance@aupulens.com",
      role,
      tenantId: tId,
    },
  };
}

describe("Accounting & Finance API Verification (Module 6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockAuth.mockResolvedValue(makeSession());
    mockApplySemanticRulesAndClassify.mockResolvedValue({ ok: true, body: {} });

    // countDocuments supports both .session() chaining and direct await
    mockJournalEntryCountDocuments.mockImplementation(() => {
      const p = Promise.resolve(0) as any;
      p.session = () => Promise.resolve(0);
      return p;
    });

    // Foreign record detection: only returns truthy if checking $nin ownTenantIds and matches foreign id
    mockAccountExists.mockImplementation(async (filter: any) => {
      if (filter?.tenantId?.$nin) {
        if (filter._id === foreignAccountId) {
          return { _id: foreignAccountId };
        }
        return null;
      }
      return { _id: filter._id };
    });

    mockCustomerExists.mockImplementation(async (filter: any) => {
      if (filter?.tenantId?.$nin) {
        if (filter._id === "654321654321654321654388") {
          return { _id: filter._id };
        }
        return null;
      }
      return { _id: filter._id };
    });

    mockAssertTransactionNotLocked.mockResolvedValue(undefined);
  });

  describe("1. GET /api/finance/journal-entries", () => {
    it("returns 401 when unauthenticated", async () => {
      mockAuth.mockResolvedValueOnce(null);
      const req = new NextRequest("http://localhost/api/finance/journal-entries");
      const res = await getJournals(req);
      expect(res.status).toBe(401);
    });

    it("filters strictly by session tenantId", async () => {
      mockJournalEntryCountDocuments.mockImplementationOnce(() => Promise.resolve(2) as any);
      const mockQueryChain = {
        sort: vi.fn().mockReturnThis(),
        skip: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        populate: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValueOnce([
          { _id: "je-1", tenantId, header: { name: "JE/2026/0001" } },
          { _id: "je-2", tenantId, header: { name: "JE/2026/0002" } },
        ]),
      };
      mockJournalEntryFind.mockReturnValueOnce(mockQueryChain);

      const req = new NextRequest("http://localhost/api/finance/journal-entries?search=JE/2026");
      const res = await getJournals(req);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.total).toBe(2);
      expect(data.items).toHaveLength(2);
      expect(mockJournalEntryCountDocuments).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId })
      );
    });
  });

  describe("2. POST /api/finance/journal-entries (Double-entry & Immutability Guards)", () => {
    it("returns 400 when a line has negative debit or credit", async () => {
      const payload = {
        header: { journalType: "general", date: new Date().toISOString() },
        lineIds: [
          { accountId: ownAccountId, debit: -500, credit: 0 },
          { accountId: secondAccountId, debit: 0, credit: -500 },
        ],
      };
      const req = new NextRequest("http://localhost/api/finance/journal-entries", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const res = await createJournal(req);
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/Negative values are not allowed/i);
    });

    it("returns 400 when Total Debit does not equal Total Credit", async () => {
      const payload = {
        header: { journalType: "general", date: new Date().toISOString() },
        status: "posted",
        lineIds: [
          { accountId: ownAccountId, debit: 1000, credit: 0 },
          { accountId: secondAccountId, debit: 0, credit: 950 },
        ],
      };
      const req = new NextRequest("http://localhost/api/finance/journal-entries", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const res = await createJournal(req);
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/Unbalanced journal entry/i);
    });

    it("returns 400 when referencing foreign accounts or partners", async () => {
      const payload = {
        header: { journalType: "general", date: new Date().toISOString() },
        lineIds: [
          { accountId: foreignAccountId, debit: 500, credit: 0 },
          { accountId: ownAccountId, debit: 0, credit: 500 },
        ],
      };
      const req = new NextRequest("http://localhost/api/finance/journal-entries", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const res = await createJournal(req);
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/linked record was not found/i);
    });

    it("enforces period lock (returns 403 on TransactionLockError)", async () => {
      const { TransactionLockError } = await import("@/lib/accounting/transactionLock");
      mockAssertTransactionNotLocked.mockRejectedValueOnce(
        new TransactionLockError("Module accountant is locked up to 2026-03-31")
      );

      const payload = {
        header: { journalType: "general", date: "2026-03-15T00:00:00.000Z" },
        lineIds: [
          { accountId: ownAccountId, debit: 500, credit: 0 },
          { accountId: secondAccountId, debit: 0, credit: 500 },
        ],
      };
      const req = new NextRequest("http://localhost/api/finance/journal-entries", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const res = await createJournal(req);
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toMatch(/locked up to/i);
    });

    it("creates balanced entry and strips client-injected audit fields (MA-7)", async () => {
      const createdRecord = {
        _id: "je-new-123",
        tenantId,
        header: { name: "GEN/2026/0001", journalType: "general" },
        voucherStatus: VOUCHER_STATUS.DRAFT,
        status: DOCUMENT_STATUS.DRAFT,
      };
      mockJournalEntryCreate.mockResolvedValueOnce(createdRecord);

      const payload = {
        header: { journalType: "general", date: new Date().toISOString() },
        lineIds: [
          { accountId: ownAccountId, debit: 2500, credit: 0 },
          { accountId: secondAccountId, debit: 0, credit: 2500 },
        ],
        // Client trying to forge approval/validation stamps
        validatedAt: new Date(),
        validatedBy: "hacker-user-id",
        approvalDetails: { approvedBy: "hacker-user-id" },
      };

      const req = new NextRequest("http://localhost/api/finance/journal-entries", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      const res = await createJournal(req);
      expect(res.status).toBe(200);
      expect(mockJournalEntryCreate).toHaveBeenCalled();
      const createCallArg = mockJournalEntryCreate.mock.calls[0][0];
      // Assert audit fields were stripped before creation
      expect(createCallArg.validatedBy).toBeUndefined();
      expect(createCallArg.approvalDetails).toBeUndefined();
    });
  });

  describe("3. PATCH /api/finance/journal-entries/[id] (Immutability & Transitions)", () => {
    it("returns 400 when attempting to edit a posted voucher", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-posted-1",
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        voucherStatus: VOUCHER_STATUS.POSTED,
        header: { date: new Date() },
      });

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-posted-1", {
        method: "PATCH",
        body: JSON.stringify({
          lineIds: [
            { accountId: ownAccountId, debit: 1000, credit: 0 },
            { accountId: secondAccountId, debit: 0, credit: 1000 },
          ],
        }),
      });
      const res = await patchJournalById(req, { params: Promise.resolve({ id: "je-posted-1" }) });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/Posted vouchers are immutable/i);
    });

    it("returns 400 on invalid voucher status transition", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-draft-1",
        tenantId,
        status: DOCUMENT_STATUS.DRAFT,
        voucherStatus: VOUCHER_STATUS.DRAFT,
        header: { date: new Date() },
      });

      // Draft directly to rejected without being validated/pending approval is invalid
      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-draft-1", {
        method: "PATCH",
        body: JSON.stringify({
          voucherStatus: "rejected",
        }),
      });
      const res = await patchJournalById(req, { params: Promise.resolve({ id: "je-draft-1" }) });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/Invalid status transition/i);
    });

    it("allows updating an unlocked draft journal entry", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-draft-1",
        tenantId,
        status: DOCUMENT_STATUS.DRAFT,
        voucherStatus: VOUCHER_STATUS.DRAFT,
        header: { date: new Date() },
        lineIds: [],
      });
      mockJournalEntryFindOneAndUpdate.mockResolvedValueOnce({
        _id: "je-draft-1",
        tenantId,
        status: DOCUMENT_STATUS.DRAFT,
        lineIds: [
          { accountId: ownAccountId, debit: 750, credit: 0 },
          { accountId: secondAccountId, debit: 0, credit: 750 },
        ],
      });

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-draft-1", {
        method: "PATCH",
        body: JSON.stringify({
          lineIds: [
            { accountId: ownAccountId, debit: 750, credit: 0 },
            { accountId: secondAccountId, debit: 0, credit: 750 },
          ],
        }),
      });
      const res = await patchJournalById(req, { params: Promise.resolve({ id: "je-draft-1" }) });
      expect(res.status).toBe(200);
    });
  });

  describe("4. DELETE /api/finance/journal-entries/[id]", () => {
    it("returns 400 when attempting to delete a posted entry", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-posted-2",
        tenantId,
        voucherStatus: VOUCHER_STATUS.POSTED,
        header: { date: new Date() },
      });

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-posted-2", {
        method: "DELETE",
      });
      const res = await deleteJournalById(req, { params: Promise.resolve({ id: "je-posted-2" }) });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/Cannot delete posted or approved/i);
    });

    it("returns 400 when attempting to delete an approved entry", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-approved-1",
        tenantId,
        voucherStatus: VOUCHER_STATUS.APPROVED,
        header: { date: new Date() },
      });

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-approved-1", {
        method: "DELETE",
      });
      const res = await deleteJournalById(req, { params: Promise.resolve({ id: "je-approved-1" }) });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/Cannot delete posted or approved/i);
    });

    it("returns 400 when attempting to delete an entry with status posted even if voucherStatus is draft", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-posted-status",
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        voucherStatus: VOUCHER_STATUS.DRAFT,
        header: { date: new Date() },
      });

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-posted-status", {
        method: "DELETE",
      });
      const res = await deleteJournalById(req, { params: Promise.resolve({ id: "je-posted-status" }) });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/Cannot delete posted or approved/i);
    });

    it("successfully deletes a draft entry when period is open", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-draft-del",
        tenantId,
        voucherStatus: VOUCHER_STATUS.DRAFT,
        header: { date: new Date() },
      });
      mockJournalEntryFindOneAndDelete.mockResolvedValueOnce({ _id: "je-draft-del" });

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-draft-del", {
        method: "DELETE",
      });
      const res = await deleteJournalById(req, { params: Promise.resolve({ id: "je-draft-del" }) });
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.message).toMatch(/deleted/i);
      expect(mockJournalEntryFindOneAndDelete).toHaveBeenCalledWith({ _id: "je-draft-del", tenantId });
    });
  });

  describe("5. POST /api/finance/journal-entries/[id]/reverse (Reversals & Swap)", () => {
    it("returns 400 if entry is not posted", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-draft-rev",
        tenantId,
        status: DOCUMENT_STATUS.DRAFT,
      });

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-draft-rev/reverse", {
        method: "POST",
      });
      const res = await reverseJournal(req, { params: Promise.resolve({ id: "je-draft-rev" }) });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/Only posted journal entries can be reversed/i);
    });

    it("returns 400 if entry has already been reversed", async () => {
      mockJournalEntryFindOne.mockResolvedValueOnce({
        _id: "je-already-rev",
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        isReversed: true,
      });

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-already-rev/reverse", {
        method: "POST",
      });
      const res = await reverseJournal(req, { params: Promise.resolve({ id: "je-already-rev" }) });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toMatch(/already been reversed/i);
    });

    it("creates a mirror-image reversal swapping debits and credits and links reversedEntryId", async () => {
      const originalEntry = {
        _id: "je-orig-post",
        tenantId,
        status: DOCUMENT_STATUS.POSTED,
        isReversed: false,
        header: { name: "JE/2026/0001", journalType: "general" },
        voucherType: "journal",
        lineIds: [
          { accountId: ownAccountId, debit: 5000, credit: 0, label: "Original Debit" },
          { accountId: secondAccountId, debit: 0, credit: 5000, label: "Original Credit" },
        ],
        totals: { amountUntaxed: 5000, amountTax: 0, amountTotal: 5000 },
        chatter: [] as any[],
        save: vi.fn().mockResolvedValue(true),
      };
      mockJournalEntryFindOne.mockResolvedValueOnce(originalEntry);
      mockJournalEntryUpdateOne.mockResolvedValueOnce({ modifiedCount: 1 });

      const reversalCreated = {
        _id: "je-reversal-new",
        tenantId,
        header: { name: "REV/2026/0001", ref: "REV-JE/2026/0001" },
        voucherStatus: VOUCHER_STATUS.POSTED,
        status: DOCUMENT_STATUS.POSTED,
      };
      mockJournalEntryCreate.mockResolvedValueOnce(reversalCreated);

      const req = new NextRequest("http://localhost/api/finance/journal-entries/je-orig-post/reverse", {
        method: "POST",
      });
      const res = await reverseJournal(req, { params: Promise.resolve({ id: "je-orig-post" }) });
      expect(res.status).toBe(200);

      // Verify createJournalEntry received swapped lines
      expect(mockJournalEntryCreate).toHaveBeenCalled();
      const createArg = mockJournalEntryCreate.mock.calls[0][0];
      expect(createArg.lineIds[0].debit).toBe(0);
      expect(createArg.lineIds[0].credit).toBe(5000);
      expect(createArg.lineIds[1].debit).toBe(5000);
      expect(createArg.lineIds[1].credit).toBe(0);

      // Verify original marked as reversed atomically via updateOne (no in-place save())
      expect(mockJournalEntryUpdateOne).toHaveBeenCalledWith(
        { _id: "je-orig-post", tenantId, isReversed: { $ne: true } },
        expect.objectContaining({
          $set: { isReversed: true, reversalEntryId: "je-reversal-new" },
        }),
        expect.anything(),
      );
      expect(originalEntry.save).not.toHaveBeenCalled();
    });
  });

  describe("6. Legacy Accounting Security & Retirement (D-03)", () => {
    it("PATCH /api/accounting/invoices/[id] returns 410 Gone", async () => {
      const res = await legacyPatchInvoice();
      expect(res.status).toBe(410);
      const data = await res.json();
      expect(data.error).toMatch(/retired/i);
    });

    it("POST /api/accounting/invoices/from-order returns 410 Gone", async () => {
      const res = await legacyFromOrder();
      expect(res.status).toBe(410);
      const data = await res.json();
      expect(data.error).toMatch(/retired/i);
    });

    it("GET /api/accounting/accounts returns 403 for unauthorized role", async () => {
      mockAuth.mockResolvedValueOnce(makeSession("guest"));
      const req = new NextRequest("http://localhost/api/accounting/accounts");
      const res = await legacyGetAccounts(req);
      expect(res.status).toBe(403);
    });

    it("GET /api/accounting/accounts returns 200 for finance role", async () => {
      mockAuth.mockResolvedValueOnce(makeSession("finance"));
      const mockQuery = {
        sort: vi.fn().mockReturnThis(),
        lean: vi.fn().mockResolvedValueOnce([
          { _id: "acc-1", code: "1001", name: "Bank Ledger", tenantId },
        ]),
      };
      mockAccountFind.mockReturnValueOnce(mockQuery);

      const req = new NextRequest("http://localhost/api/accounting/accounts");
      const res = await legacyGetAccounts(req);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.items).toHaveLength(1);
    });
  });
});
