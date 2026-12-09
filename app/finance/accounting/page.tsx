import { redirect } from "next/navigation";

// COA-10 (PRD §67.6): Accounting's entry point is the Accounts screen (the old chart page redirects there too).
export default function AccountingPage() {
  redirect("/finance/accounting/accounts");
}
