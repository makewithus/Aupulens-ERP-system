"use client";

import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { financeSidebarConfig } from "@/config/sidebar/finance";
import { RecordWorkspace } from "@/components/finance/RecordWorkspace";
import { isBusinessOwnerL0Role } from "@/lib/finance/displayLabels";

/** SCR-02: one sentence in, a checked entry out. */
export default function FinanceRecordPage() {
  const { data: session } = useSession();
  const role = (session?.user as { role?: string } | undefined)?.role;
  return (
    <DashboardLayout
      sidebarSections={financeSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Finance"
      pageName="Record"
      breadcrumbs={[{ label: "Finance", href: "/finance/today" }, { label: "Record" }]}
      userName={session?.user?.name ?? "User"}
      userEmail={session?.user?.email ?? ""}
      userRole={role ?? "finance"}
      onSignOut={() => signOut({ callbackUrl: "/auth/finance" })}
    >
      <RecordWorkspace hideAccountCodes={isBusinessOwnerL0Role(role)} />
    </DashboardLayout>
  );
}
