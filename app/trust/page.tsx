"use client";

import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { ShieldCheck } from "lucide-react";

interface TrustData {
  product: string;
  primaryResidency: Record<string, string>;
  encryption: { inTransit: string; atRest: string };
  auditTrail: { collection: string; immutable: boolean; hashChained: string };
  accessControls: string[];
  aiGovernance: string[];
  subprocessors: Array<{ name: string; purpose: string; region: string }>;
  securityContact: string;
}

export default function PublicTrustPage() {
  const [trust, setTrust] = useState<TrustData | null>(null);

  useEffect(() => {
    fetch("/api/trust")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (j?.trust) setTrust(j.trust);
      })
      .catch(() => undefined);
  }, []);

  return (
    <main className="min-h-screen bg-background text-foreground py-12 px-4 md:px-8 max-w-4xl mx-auto space-y-6">
      <div className="flex items-center justify-between border-b pb-4">
        <div className="flex items-center gap-2.5">
          <ShieldCheck className="h-7 w-7 text-primary" />
          <div>
            <h1 className="text-2xl font-semibold">Aupulens Trust Center</h1>
            <p className="text-sm text-muted-foreground">
              Security, data residency, immutable books auditability, and AI governance controls
            </p>
          </div>
        </div>
        <Badge variant="outline">India First · SOC 2 / ISO Ready</Badge>
      </div>

      {trust && (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Card className="bg-card">
              <CardHeader><CardTitle className="text-base">Encryption &amp; Residency</CardTitle></CardHeader>
              <CardContent className="text-sm space-y-2">
                <p><span className="font-medium">India Residency:</span> {trust.primaryResidency.IN}</p>
                <p><span className="font-medium">In Transit:</span> {trust.encryption.inTransit}</p>
                <p><span className="font-medium">At Rest:</span> {trust.encryption.atRest}</p>
              </CardContent>
            </Card>
            <Card className="bg-card">
              <CardHeader><CardTitle className="text-base">Immutable Edit Log</CardTitle></CardHeader>
              <CardContent className="text-sm space-y-2">
                <p><span className="font-medium">Store:</span> {trust.auditTrail.collection} (append-only)</p>
                <p><span className="font-medium">Integrity:</span> {trust.auditTrail.hashChained}</p>
                <p><span className="font-medium">Contact:</span> {trust.securityContact}</p>
              </CardContent>
            </Card>
          </div>

          <Card className="bg-card">
            <CardHeader><CardTitle className="text-base">Platform &amp; AI Controls</CardTitle></CardHeader>
            <CardContent className="text-sm grid grid-cols-1 md:grid-cols-2 gap-4">
              <ul className="list-disc pl-5 space-y-1.5">
                {trust.accessControls.map((c) => <li key={c}>{c}</li>)}
              </ul>
              <ul className="list-disc pl-5 space-y-1.5">
                {trust.aiGovernance.map((g) => <li key={g}>{g}</li>)}
              </ul>
            </CardContent>
          </Card>

          <Card className="bg-card">
            <CardHeader><CardTitle className="text-base">Subprocessors</CardTitle></CardHeader>
            <CardContent className="text-sm divide-y">
              {trust.subprocessors.map((s) => (
                <div key={s.name} className="py-2 flex justify-between gap-4">
                  <span className="font-medium">{s.name}</span>
                  <span className="text-muted-foreground">{s.purpose} · {s.region}</span>
                </div>
              ))}
            </CardContent>
          </Card>
        </>
      )}
    </main>
  );
}

