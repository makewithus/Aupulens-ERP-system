import { describe, expect, it, vi, beforeEach } from "vitest";
import { runPOMatching } from "@/lib/accounting/matching";
import Invoice from "@/models/finance/Invoice";
import PurchaseOrder from "@/models/finance/PurchaseOrder";

vi.mock("@/models/finance/Invoice", () => {
  return {
    default: {
      findOne: vi.fn(),
      find: vi.fn(),
    },
  };
});

const otherMatchedBills = (bills: object[]) =>
  vi.mocked(Invoice.find).mockReturnValue({ select: () => ({ lean: async () => bills }) } as any);

vi.mock("@/models/finance/PurchaseOrder", () => {
  return {
    default: {
      findOne: vi.fn(),
    },
  };
});

describe("Purchase Order Matching (2-Way & 3-Way)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    otherMatchedBills([]);
  });

  const po = (billedQty: number) => ({
    _id: "po123",
    name: "PO/2026/0001",
    orderLines: [{ productId: "prod1", name: "Laptop", productQty: 4, priceUnit: 50000, receivedQty: 4, billedQty }],
    save: vi.fn().mockResolvedValue(true),
  });
  const bill = (quantity: number, extra: object = {}) => ({
    _id: "inv123",
    moveType: "in_invoice",
    poReference: "PO/2026/0001",
    poMatchType: "2_way",
    poMatchStatus: "pending",
    invoiceLines: [{ productId: "prod1", name: "Laptop", quantity, priceUnit: 50000 }],
    save: vi.fn().mockResolvedValue(true),
    ...extra,
  });

  it("C-13: running the match repeatedly keeps billedQty at the matched total", async () => {
    const order = po(0);
    vi.mocked(Invoice.findOne).mockResolvedValue(bill(2) as any);
    vi.mocked(PurchaseOrder.findOne).mockResolvedValue(order as any);
    await runPOMatching("inv123", "t1");
    await runPOMatching("inv123", "t1");
    expect(order.orderLines[0].billedQty).toBe(2);
  });

  it("C-14: quantities already billed by other matched bills count against the PO", async () => {
    otherMatchedBills([{ invoiceLines: [{ productId: "prod1", quantity: 3 }] }]);
    const order = po(3);
    vi.mocked(Invoice.findOne).mockResolvedValue(bill(2) as any);
    vi.mocked(PurchaseOrder.findOne).mockResolvedValue(order as any);
    const result = await runPOMatching("inv123", "t1");
    expect(result?.poMatchStatus).toBe("mismatch");
    expect(result?.discrepancyNotes).toContain("plus 3 already billed");
    expect(order.orderLines[0].billedQty).toBe(3);
  });

  it("C-14: the same product split across two lines is checked as one total", async () => {
    const b = bill(0, { invoiceLines: [{ productId: "prod1", name: "Laptop", quantity: 3, priceUnit: 50000 }, { productId: "prod1", name: "Laptop", quantity: 2, priceUnit: 50000 }] });
    vi.mocked(Invoice.findOne).mockResolvedValue(b as any);
    vi.mocked(PurchaseOrder.findOne).mockResolvedValue(po(0) as any);
    expect((await runPOMatching("inv123", "t1"))?.poMatchStatus).toBe("mismatch");
  });

  it("C-16: a bill without a PO keeps the status the user set", async () => {
    const b = bill(1, { poReference: "", poMatchStatus: "matched" });
    vi.mocked(Invoice.findOne).mockResolvedValue(b as any);
    await runPOMatching("inv123", "t1");
    expect(b.poMatchStatus).toBe("matched");
    expect(b.save).not.toHaveBeenCalled();
  });

  it("successfully matches 2-way when price and quantity match PO exactly", async () => {
    const mockInvoice = {
      _id: "inv123",
      moveType: "in_invoice",
      poReference: "PO/2026/0001",
      poMatchType: "2_way",
      poMatchStatus: "pending",
      invoiceLines: [
        {
          productId: "prod1",
          name: "Laptop",
          quantity: 2,
          priceUnit: 50000,
        },
      ],
      save: vi.fn().mockResolvedValue(true),
    };

    const mockPO = {
      _id: "po123",
      name: "PO/2026/0001",
      orderLines: [
        {
          productId: "prod1",
          name: "Laptop",
          productQty: 2,
          priceUnit: 50000,
          billedQty: 0,
        },
      ],
      save: vi.fn().mockResolvedValue(true),
    };

    vi.mocked(Invoice.findOne).mockResolvedValue(mockInvoice as any);
    vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

    const result = await runPOMatching("inv123", "default-tenant");

    expect(result?.poMatchStatus).toBe("matched");
    expect(result?.manualReviewRequired).toBe(false);
    expect(mockInvoice.poMatchStatus).toBe("matched");
    expect(mockPO.orderLines[0].billedQty).toBe(2);
  });

  it("detects a mismatch when bill price exceeds PO price", async () => {
    const mockInvoice = {
      _id: "inv123",
      moveType: "in_invoice",
      poReference: "PO/2026/0001",
      poMatchType: "2_way",
      invoiceLines: [
        {
          productId: "prod1",
          name: "Laptop",
          quantity: 2,
          priceUnit: 55000, // Exceeds PO unit price (50000)
        },
      ],
      save: vi.fn().mockResolvedValue(true),
    };

    const mockPO = {
      _id: "po123",
      name: "PO/2026/0001",
      orderLines: [
        {
          productId: "prod1",
          name: "Laptop",
          productQty: 2,
          priceUnit: 50000,
          billedQty: 0,
        },
      ],
      save: vi.fn().mockResolvedValue(true),
    };

    vi.mocked(Invoice.findOne).mockResolvedValue(mockInvoice as any);
    vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

    const result = await runPOMatching("inv123", "default-tenant");

    expect(result?.poMatchStatus).toBe("mismatch");
    expect(result?.manualReviewRequired).toBe(true);
    expect(result?.discrepancyNotes).toContain("Price mismatch");
  });

  it("detects a mismatch when 3-way matching is active and bill quantity exceeds received quantity", async () => {
    const mockInvoice = {
      _id: "inv123",
      moveType: "in_invoice",
      poReference: "PO/2026/0001",
      poMatchType: "3_way", // 3-way matching active
      invoiceLines: [
        {
          productId: "prod1",
          name: "Laptop",
          quantity: 2, // Wants to bill 2 units
          priceUnit: 50000,
        },
      ],
      save: vi.fn().mockResolvedValue(true),
    };

    const mockPO = {
      _id: "po123",
      name: "PO/2026/0001",
      orderLines: [
        {
          productId: "prod1",
          name: "Laptop",
          productQty: 5,
          priceUnit: 50000,
          receivedQty: 1, // Only 1 unit received so far via Goods Receipt
          billedQty: 0,
        },
      ],
      save: vi.fn().mockResolvedValue(true),
    };

    vi.mocked(Invoice.findOne).mockResolvedValue(mockInvoice as any);
    vi.mocked(PurchaseOrder.findOne).mockResolvedValue(mockPO as any);

    const result = await runPOMatching("inv123", "default-tenant");

    expect(result?.poMatchStatus).toBe("mismatch");
    expect(result?.manualReviewRequired).toBe(true);
    expect(result?.discrepancyNotes).toContain("exceeds received quantity");
  });
});
