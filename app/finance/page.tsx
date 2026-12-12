import { redirect } from "next/navigation";
import { isDemoMode } from "@/lib/demo/config";
import { DemoFinancePageClient } from "@/components/demo/DemoFinancePageClient";

export default function FinancePage() {
  if (!isDemoMode()) {
    redirect("/finance/summary");
  }
  return <DemoFinancePageClient />;
}
