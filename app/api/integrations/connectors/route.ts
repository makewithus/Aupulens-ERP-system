import { NextResponse } from "next/server";
import { auth } from "@/auth";
import dbConnect from "@/lib/db";
import { getPack } from "@/lib/country-packs/loader";
import { accountSuggestions, catalogueFor } from "@/lib/connect/connectScreen";

// GET /api/integrations/connectors (INT-11, §64.11 GET /catalogue): connectors for the workspace's country pack
// (metadata only, no secrets), its active accounts and the wizard's pre-filled account suggestions.
export async function GET() {
  const session = await auth();
  const tenantId = session?.user?.tenantId;
  if (!tenantId) return NextResponse.json({ success: false }, { status: 401 });
  await dbConnect();
  const country = (await getPack(tenantId)).pack.packId;
  const { accounts, suggestions } = await accountSuggestions(tenantId);
  return NextResponse.json({ success: true, data: { country, connectors: catalogueFor(country), accounts, suggestions } });
}
