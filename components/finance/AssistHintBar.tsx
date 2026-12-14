"use client";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Sparkles, X } from "lucide-react";
import { useAssist } from "@/hooks/useAssist";

export function AssistHintBar({
  form,
  description,
  vendorId,
  vendorName,
  amount,
  enabled = true,
  onApply,
}: {
  form: "bill" | "expense" | "journal";
  description?: string;
  vendorId?: string;
  vendorName?: string;
  amount?: number;
  enabled?: boolean;
  onApply: (s: { accountId: string; accountCode: string; accountName: string; tdsSection?: string; hsnSacCode?: string }) => void;
}) {
  const { suggestion, latencyMs, dismiss } = useAssist(form, {
    description,
    vendorId,
    vendorName,
    amount,
    enabled,
  });

  if (!suggestion) return null;

  return (
    <div className="mb-3 border border-border/60 bg-muted/20 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles className="h-3.5 w-3.5 text-primary shrink-0" />
        <span className="font-medium">
          Suggested ledger:{" "}
          <span className="font-mono text-foreground">
            {suggestion.accountCode ? `${suggestion.accountCode} ` : ""}
            {suggestion.accountName}
          </span>
        </span>
        {suggestion.tdsSection && (
          <Badge variant="outline" className="rounded-none font-mono text-[10px]">
            TDS {suggestion.tdsSection}
          </Badge>
        )}
        <span className="font-mono text-[11px] text-muted-foreground">
          {suggestion.source} · {latencyMs ?? 0}ms
        </span>
      </div>
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 rounded-none font-mono text-[11px] cursor-pointer"
          onClick={() => onApply(suggestion)}
        >
          Apply Coding
        </Button>
        <Button
          type="button"
          size="icon"
          variant="ghost"
          aria-label="Dismiss assist suggestion"
          className="h-7 w-7 rounded-none cursor-pointer"
          onClick={dismiss}
        >
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>
    </div>
  );
}

