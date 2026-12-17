"use client";

import { useCallback, useEffect, useState } from "react";
import { useSession, signOut } from "next-auth/react";
import { DashboardLayout } from "@/components/dashboard/DashboardLayout";
import { adminSidebarConfig } from "@/config/sidebar/admin";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Download, KeyRound, Lock, RefreshCw, ShieldCheck, UserCheck } from "lucide-react";
import { toast } from "sonner";

interface SecuritySettingsDto {
  mfaPolicy: "optional" | "admins_approvers" | "all";
  sessionMinutes: number;
  ipAllowList: string[];
  auditRetentionDays: number;
  booksRetentionYears: number;
  dataResidency: string;
  supportAccessConsent?: {
    granted: boolean;
    until?: string;
    reason?: string;
  };
}

interface PrivacyReqDto {
  _id: string;
  requestType: string;
  subjectEmail: string;
  status: string;
  legalHold: boolean;
  createdAt: string;
}

interface AuditRowDto {
  _id: string;
  seq?: number;
  at: string;
  docType: string;
  action: string;
  docNumber?: string;
  actor?: { kind?: string; name?: string; id?: string };
}

export default function SecurityAndTrustPage() {
  const { data: session } = useSession();
  const [settings, setSettings] = useState<SecuritySettingsDto | null>(null);
  const [mfaEnabled, setMfaEnabled] = useState(false);
  const [mfaSetupSecret, setMfaSetupSecret] = useState("");
  const [mfaCode, setMfaCode] = useState("");
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [audits, setAudits] = useState<AuditRowDto[]>([]);
  const [privacyReqs, setPrivacyReqs] = useState<PrivacyReqDto[]>([]);
  const [privacyEmail, setPrivacyEmail] = useState("");
  const [privacyType, setPrivacyType] = useState<"access" | "correction" | "erasure" | "data_export">("access");
  const [loading, setLoading] = useState(true);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [sRes, mRes, aRes, pRes] = await Promise.all([
        fetch("/api/security/settings", { cache: "no-store" }),
        fetch("/api/security/mfa", { cache: "no-store" }),
        fetch("/api/audit-events?limit=20", { cache: "no-store" }),
        fetch("/api/privacy/requests", { cache: "no-store" }),
      ]);
      if (sRes.ok) {
        const sj = await sRes.json();
        setSettings(sj.settings);
      }
      if (mRes.ok) {
        const mj = await mRes.json();
        setMfaEnabled(Boolean(mj.mfaEnabled));
      }
      if (aRes.ok) {
        const aj = await aRes.json();
        setAudits(aj.items ?? aj.events ?? []);
      }
      if (pRes.ok) {
        const pj = await pRes.json();
        setPrivacyReqs(pj.requests ?? []);
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const updatePolicy = async (patch: Record<string, unknown>, message: string) => {
    const res = await fetch("/api/security/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(json.error || "Failed to update security setting");
      return;
    }
    setSettings(json.settings);
    toast.success(message);
  };

  const handleStartMfa = async () => {
    const res = await fetch("/api/security/mfa", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "setup" }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return toast.error(json.error || "MFA setup failed");
    setMfaSetupSecret(json.secret || "");
    toast.success("Authenticator secret generated. Enter the 6-digit code to activate.");
  };

  const handleVerifyMfa = async () => {
    const res = await fetch("/api/security/mfa", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "verify", code: mfaCode }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) return toast.error(json.error || "Verification failed");
    setMfaEnabled(true);
    setMfaSetupSecret("");
    setMfaCode("");
    if (Array.isArray(json.backupCodes)) setBackupCodes(json.backupCodes);
    toast.success("MFA verified and active");
  };

  const handleDownload90DayCsv = () => {
    const since = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
    window.location.href = `/api/audit-events/export?format=csv&from=${since}`;
  };

  const handleCreatePrivacy = async () => {
    if (!privacyEmail.trim()) return toast.error("Enter subject email");
    const res = await fetch("/api/privacy/requests", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestType: privacyType, subjectEmail: privacyEmail }),
    });
    if (!res.ok) return toast.error("Failed to create request");
    setPrivacyEmail("");
    toast.success("Privacy request recorded");
    await loadAll();
  };

  return (
    <DashboardLayout
      sidebarSections={adminSidebarConfig}
      companyName="Aupulens"
      dashboardTitle="Security & Trust"
      pageName="Security & Trust"
      breadcrumbs={[{ label: "Admin", href: "/admin/dashboard" }, { label: "Security & Trust" }]}
      userName={session?.user?.name ?? "Admin"}
      userEmail={session?.user?.email || ""}
      userRole={(session?.user?.role as string) || "admin"}
      onSignOut={() => signOut({ callbackUrl: "/" })}
      onRefresh={loadAll}
    >
      <div className="space-y-6 p-4 md:p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
              <ShieldCheck className="h-6 w-6 text-primary" />
              Security, Privacy &amp; Trust
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Workspace MFA enforcement, support consent, DPDP privacy rights, and tamper-evident audit exports.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={handleDownload90DayCsv}>
              <Download className="h-4 w-4 mr-1.5" />
              Export 90-Day Audit CSV
            </Button>
            <Button variant="outline" size="sm" onClick={loadAll} disabled={loading}>
              <RefreshCw className="h-4 w-4 mr-1.5" />
              Refresh
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Card className="bg-card">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Lock className="h-4 w-4" /> Workspace Security Policy
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              {settings && (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <label htmlFor="mfa-policy-select" className="text-sm font-medium block">
                        MFA Policy
                      </label>
                      <span className="text-xs text-muted-foreground">
                        Lockout: 10 failed attempts / 15m · Residency: {settings.dataResidency}
                      </span>
                    </div>
                    <select
                      id="mfa-policy-select"
                      name="mfaPolicy"
                      value={settings.mfaPolicy}
                      onChange={(e) => updatePolicy({ mfaPolicy: e.target.value }, "MFA policy updated")}
                      className="h-9 rounded-none border bg-background px-3 text-sm"
                    >
                      <option value="optional">Optional</option>
                      <option value="admins_approvers">Admins &amp; Approvers</option>
                      <option value="all">All Users</option>
                    </select>
                  </div>

                  <div className="flex items-center justify-between gap-3 pt-2 border-t">
                    <div>
                      <p className="text-sm font-medium">Support Break-Glass Access</p>
                      <p className="text-xs text-muted-foreground">
                        {settings.supportAccessConsent?.granted
                          ? `Granted until ${settings.supportAccessConsent.until ? new Date(settings.supportAccessConsent.until).toLocaleString() : "manual revoke"}`
                          : "Disabled — support cannot inspect tenant data without consent"}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant={settings.supportAccessConsent?.granted ? "destructive" : "outline"}
                      onClick={() =>
                        updatePolicy(
                          {
                            supportAccessConsent: settings.supportAccessConsent?.granted
                              ? { granted: false }
                              : { granted: true, hours: 24, reason: "Owner troubleshooting consent" },
                          },
                          settings.supportAccessConsent?.granted ? "Support consent revoked" : "24h support consent granted",
                        )
                      }
                    >
                      {settings.supportAccessConsent?.granted ? "Revoke Consent" : "Grant 24h Consent"}
                    </Button>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          <Card className="bg-card">
            <CardHeader>
              <CardTitle className="text-base flex items-center justify-between">
                <span className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4" /> My Authenticator (TOTP)
                </span>
                <Badge variant={mfaEnabled ? "default" : "outline"}>
                  {mfaEnabled ? "Active" : "Not Enabled"}
                </Badge>
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {!mfaSetupSecret ? (
                <Button size="sm" onClick={handleStartMfa}>
                  {mfaEnabled ? "Rotate Authenticator Secret" : "Setup Authenticator MFA"}
                </Button>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-muted-foreground">
                    Add secret key in Google Authenticator / Authy: <code className="font-mono text-foreground">{mfaSetupSecret}</code>
                  </p>
                  <div className="flex gap-2">
                    <Input
                      id="mfa-verify-code"
                      name="mfaCode"
                      placeholder="6-digit TOTP code"
                      value={mfaCode}
                      onChange={(e) => setMfaCode(e.target.value)}
                      className="max-w-[200px]"
                    />
                    <Button size="sm" onClick={handleVerifyMfa}>Verify &amp; Activate</Button>
                  </div>
                </div>
              )}
              {backupCodes.length > 0 && (
                <div className="p-2 border bg-muted/40 text-xs">
                  <p className="font-medium mb-1">Save backup codes securely (shown once):</p>
                  <p className="font-mono">{backupCodes.join(" · ")}</p>
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        <Card className="bg-card">
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <UserCheck className="h-4 w-4" /> DPDP / Privacy Rights Requests
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-2 items-center">
              <select
                id="privacy-req-type"
                name="requestType"
                value={privacyType}
                onChange={(e) => setPrivacyType(e.target.value as any)}
                className="h-9 rounded-none border bg-background px-3 text-sm"
              >
                <option value="access">Access</option>
                <option value="correction">Correction</option>
                <option value="erasure">Erasure</option>
                <option value="data_export">Data Export</option>
              </select>
              <Input
                id="privacy-subject-email"
                name="subjectEmail"
                placeholder="Subject email (e.g. user@company.com)"
                value={privacyEmail}
                onChange={(e) => setPrivacyEmail(e.target.value)}
                className="max-w-xs"
              />
              <Button size="sm" onClick={handleCreatePrivacy}>Log Request</Button>
            </div>
            <div className="divide-y border text-sm">
              {privacyReqs.length === 0 ? (
                <p className="p-3 text-muted-foreground text-xs">No privacy requests logged yet.</p>
              ) : (
                privacyReqs.map((r) => (
                  <div key={r._id} className="p-2.5 flex items-center justify-between gap-2">
                    <div>
                      <span className="font-medium capitalize">{r.requestType}</span> — {r.subjectEmail}
                      {r.legalHold && <Badge variant="outline" className="ml-2">Legal Hold</Badge>}
                    </div>
                    <Badge variant="outline">{r.status}</Badge>
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>

        <Card className="bg-card">
          <CardHeader>
            <CardTitle className="text-base">Recent Hash-Chained Audit Trail (`doc_audits`)</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="divide-y border text-xs">
              {audits.length === 0 ? (
                <p className="p-3 text-muted-foreground">No recent audit events found.</p>
              ) : (
                audits.slice(0, 15).map((a) => (
                  <div key={a._id} className="p-2.5 flex flex-wrap justify-between gap-2">
                    <div>
                      <span className="font-mono text-muted-foreground mr-2">#{a.seq ?? "-"}</span>
                      <span className="font-medium">{a.docType}</span> · {a.action}
                      {a.docNumber ? ` (${a.docNumber})` : ""}
                    </div>
                    <div className="text-muted-foreground">
                      {a.actor?.name || a.actor?.id || "system"} · {a.at ? new Date(a.at).toLocaleString() : ""}
                    </div>
                  </div>
                ))
              )}
            </div>
          </CardContent>
        </Card>
      </div>
    </DashboardLayout>
  );
}

