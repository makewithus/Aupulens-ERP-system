export interface DashboardRecentOrderRow {
  id: string;
  customer: string;
  amount: number;
  stage: "Invoiced" | "Accepted" | "Draft";
  date: string;
  status: string;
}

/**
 * Resolves display customer name from a SaleOrder (supporting populated `header.partnerId`
 * and legacy shapes) without inventing placeholder names as actual customer data.
 */
export function resolveSaleOrderCustomerName(ord: any): string {
  const partner =
    ord?.header?.partnerId && typeof ord.header.partnerId === "object"
      ? ord.header.partnerId
      : ord?.partnerId && typeof ord.partnerId === "object"
        ? ord.partnerId
        : null;

  return (
    partner?.header?.displayName ||
    partner?.header?.name ||
    partner?.header?.companyName ||
    partner?.name ||
    ord?.customerName ||
    "—"
  );
}

/**
 * Maps a raw SaleOrder API record into the Sales Operational Dashboard table row shape
 * while preserving existing stage and status rules.
 */
export function mapRecentSaleOrder(ord: any): DashboardRecentOrderRow {
  const id =
    ord?.header?.name ||
    ord?.name ||
    ord?.code ||
    (ord?._id ? `SO-${String(ord._id).slice(-6).toUpperCase()}` : "SO-NEW");

  const stage: DashboardRecentOrderRow["stage"] =
    ord?.status === "invoiced"
      ? "Invoiced"
      : ord?.status === "sale" ||
          ord?.status === "done" ||
          ord?.salesOrderStatus === "confirmed" ||
          ord?.status === "approved"
        ? "Accepted"
        : "Draft";

  return {
    id,
    customer: resolveSaleOrderCustomerName(ord),
    amount: ord?.totals?.amountTotal || ord?.totalAmount || 0,
    stage,
    date: ord?.createdAt ? new Date(ord.createdAt).toLocaleDateString("en-IN") : "Recent",
    status: ord?.salesOrderStatus || ord?.status || "Pending",
  };
}

