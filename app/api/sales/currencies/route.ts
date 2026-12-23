import { NextResponse } from "next/server";
import connectDB from "@/lib/db";
import { withApiRoute } from "@/lib/platform/access/routeGuard";
import AccountingSettings from "@/models/finance/AccountingSettings";

/** COR-18: the currencies a sales document can use. Sales can't open the accounting settings route, and gets only this part of it. */
export const GET = withApiRoute({ roles: ["sales", "admin", "master-admin"] }, async (_req, { tenantId }) => {
  await connectDB();
  const settings = await AccountingSettings.findOne({ tenantId }).select("currency.baseCurrency currency.enabledCurrencies").lean<any>();
  const enabled = settings?.currency?.enabledCurrencies?.length ? settings.currency.enabledCurrencies : [{ code: "INR", symbol: "₹", name: "Indian Rupee", exchangeRate: 1 }];
  return NextResponse.json({
    success: true,
    data: {
      currency: {
        baseCurrency: settings?.currency?.baseCurrency || "INR",
        enabledCurrencies: enabled.map(({ code, symbol, name, exchangeRate }: any) => ({ code, symbol, name, exchangeRate })),
      },
    },
  });
});
