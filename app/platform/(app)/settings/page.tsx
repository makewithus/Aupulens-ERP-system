"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ADMIN_ROLE_LABELS, AdminRoleType } from "@/lib/constants/statuses";
import { CopyableId } from "@/components/platform/CopyableId";

interface AdminMe {
  id: string;
  email: string;
  name: string;
  role: string;
}

export default function PlatformSettingsPage() {
  const [me, setMe] = useState<AdminMe | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/platform/me");
      const body = await res.json().catch(() => null);
      if (body?.success && body.data) {
        setMe(body.data);
      } else {
        setError(body?.message ?? "Failed to load admin profile.");
      }
    } catch {
      setError("Failed to load admin profile.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  const roleLabel =
    me && me.role in ADMIN_ROLE_LABELS
      ? ADMIN_ROLE_LABELS[me.role as AdminRoleType]
      : me?.role ?? "—";

  return (
    <div className="space-y-6 max-w-3xl">
      <div>
        <h1 className="text-2xl font-semibold">Admin Account &amp; Settings</h1>
        <p className="text-sm text-neutral-500">
          Your signed-in Global Admin identity and links to platform-wide governance settings.
        </p>
      </div>

      {error && (
        <div className="flex items-center gap-3">
          <p className="text-sm text-red-600">{error}</p>
          <Button size="sm" variant="outline" onClick={load}>
            Retry
          </Button>
        </div>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Signed-in Identity</CardTitle>
          <CardDescription>
            Role capabilities and MFA enforcement are managed by Global Super Admins.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {loading ? (
            <p className="text-neutral-500">Loading…</p>
          ) : me ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <div className="text-xs text-neutral-500">Name</div>
                <div className="font-medium">{me.name}</div>
              </div>
              <div>
                <div className="text-xs text-neutral-500">Email</div>
                <div className="font-medium">{me.email}</div>
              </div>
              <div>
                <div className="text-xs text-neutral-500">Role</div>
                <div className="mt-1">
                  <Badge variant="secondary">{roleLabel}</Badge>
                </div>
              </div>
              <div>
                <div className="text-xs text-neutral-500">Admin ID</div>
                <div className="mt-1">
                  <CopyableId value={me.id} label="Admin ID" />
                </div>
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Security Configuration</CardTitle>
            <CardDescription>Session timeout and alert thresholds.</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/platform/security-config">
              <Button size="sm" variant="outline" className="w-full">
                Open Security Config
              </Button>
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Retention Policies</CardTitle>
            <CardDescription>Audit log retention rules by category and country.</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/platform/settings/retention">
              <Button size="sm" variant="outline" className="w-full">
                Open Retention Policies
              </Button>
            </Link>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Active Sessions</CardTitle>
            <CardDescription>Inspect and revoke Global Admin sessions.</CardDescription>
          </CardHeader>
          <CardContent>
            <Link href="/platform/admin-sessions">
              <Button size="sm" variant="outline" className="w-full">
                View Admin Sessions
              </Button>
            </Link>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

