"use client";

import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { alertBannerClass, cardSurfaceClass, positiveBadgeClass } from "@/components/finance/statements/shared";
import { Badge } from "@/components/ui/badge";
import { LedgerDrawer, type LedgerPreviewLine } from "@/components/patterns/LedgerDrawer";
import { Sparkles } from "lucide-react";

interface PreviewResponse {
  mode: "preview" | "checkpoint" | "autonomous";
  summary: string;
  counterparty: string | null;
  knownPayee: boolean;
  balanced: boolean;
  lines: LedgerPreviewLine[];
  duplicateWarning: string | null;
  taxCheck: {
    tdsNote: string;
    gstNote: string;
  };
  journalNumber?: string;
  proposalId?: string;
  reasons?: string[];
}

export function RecordTransactionBox({ onRecorded }: { onRecorded?: () => void }) {
  const inputId = useId();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<"preview" | "submit" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);

  async function run(mode: "preview" | "submit") {
    if (!text.trim()) {
      setError("Describe the transaction in one sentence first.");
      return;
    }
    setBusy(mode);
    setError(null);
    setStatusNote(null);
    try {
      const res = await fetch("/api/assist/record", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, mode }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(body.error || `Request failed (${res.status}).`);
        return;
      }
      setPreview(body);
      if (mode === "submit") {
        if (body.mode === "autonomous") {
          setStatusNote(`Posted ${body.journalNumber ?? "journal entry"} automatically.`);
          setText("");
        } else if (body.mode === "checkpoint") {
          setStatusNote("Created an approval proposal below with identical preview lines.");
        }
        onRecorded?.();
      }
    } catch {
      setError("Could not reach the Record service.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className={cardSurfaceClass}>
      <CardHeader className="pb-3 border-b border-border">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base font-medium flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-muted-foreground" aria-hidden />
            Record a transaction
          </CardTitle>
          <span className="font-mono text-[11px] uppercase tracking-wider text-muted-foreground">
            Natural language · GST/TDS &amp; period checked
          </span>
        </div>
      </CardHeader>
      <CardContent className="p-4 space-y-3">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run("preview");
          }}
          className="flex flex-col sm:flex-row gap-2"
        >
          <label htmlFor={inputId} className="sr-only">
            Transaction sentence
          </label>
          <Input
            id={inputId}
            name="recordText"
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder='e.g. Paid office rent ₹25,000 for December to Sharma Properties'
            className="rounded-none flex-1"
            disabled={busy !== null}
          />
          <div className="flex gap-2 shrink-0">
            <Button
              type="submit"
              variant="outline"
              size="sm"
              disabled={busy !== null}
              className="rounded-none h-9 px-3 font-mono text-xs"
            >
              {busy === "preview" ? "Checking..." : "Preview"}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={busy !== null}
              onClick={() => void run("submit")}
              className="rounded-none h-9 px-3 font-mono text-xs bg-foreground text-background hover:bg-foreground/90"
            >
              {busy === "submit" ? "Submitting..." : "Submit"}
            </Button>
          </div>
        </form>

        {error ? (
          <p role="alert" className={alertBannerClass}>
            {error}
          </p>
        ) : null}

        {statusNote ? (
          <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-muted/30 px-3 py-2 text-xs">
            <span className="text-foreground">{statusNote}</span>
            <Badge variant="outline" className={positiveBadgeClass}>
              {preview?.mode === "autonomous" ? "Posted" : "Staged"}
            </Badge>
          </div>
        ) : null}

        {preview ? (
          <div className="space-y-2 pt-1">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
              <Badge variant="outline" className="rounded-none font-mono text-[11px]">
                {preview.knownPayee ? "Known payee" : "First-time payee"}
              </Badge>
              <span>{preview.taxCheck?.tdsNote}</span>
              {preview.duplicateWarning ? (
                <span className="text-(--warning)">⚠ {preview.duplicateWarning}</span>
              ) : null}
            </div>
            <LedgerDrawer title={preview.summary} lines={preview.lines ?? []} defaultOpen />
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

