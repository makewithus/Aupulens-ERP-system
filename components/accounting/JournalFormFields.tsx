"use client";

import { SelectSearchAdd } from "@/components/dashboard/SelectSearchAdd";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { infoBannerClass, inputClass } from "@/components/finance/statements/shared";
import { journalEffect, linePartyType, type EffectLine } from "@/lib/finance/journalForm";
import type { PartyType } from "@/lib/accounting/classes/registry";

export type PartyOption = { _id: string; name: string; partyType: string };
export const PARTY_LABEL: Record<PartyType, string> = { customer: "Customer", vendor: "Vendor", employee: "Employee" };

/** JRN-01: the account's class decides whether a line names a party, and from which list. */
export function JournalPartyField({ hasAccount, accountClass, partner, options, failed, disabled, onChange, onAddCustomer }: {
  hasAccount: boolean;
  accountClass: unknown;
  /** The stored party: an id, or the loaded record. */
  partner: any;
  options: Record<PartyType, PartyOption[]>;
  /** Lists that could not be loaded. */
  failed: PartyType[];
  disabled?: boolean;
  onChange: (id: string) => void;
  onAddCustomer?: () => void;
}) {
  const type = hasAccount ? linePartyType(accountClass) : null;
  const partnerId = typeof partner === "string" ? partner : partner?._id ? String(partner._id) : "";
  // No party for this class. One stored earlier (by a module) is shown, not offered for editing.
  if (type === null) {
    const stored = partner?.name || Object.values(options).flat().find((p) => p._id === partnerId)?.name;
    return stored ? <span className="px-3 text-xs text-muted-foreground">{stored}</span> : null;
  }

  const label = type ? PARTY_LABEL[type] : "Party";
  const types: PartyType[] = type ? [type] : ["customer", "vendor", "employee"];
  const missing = types.filter((t) => failed.includes(t));
  return (
    <div role="group" aria-label={type ? `${label}, required` : `${label}, optional`} className="space-y-1">
      <span className="block px-3 text-[11px] text-muted-foreground">{type ? `${label} (required)` : `${label} (optional: this account has no class)`}</span>
      <SelectSearchAdd
        items={types.flatMap((t) => options[t])}
        value={partnerId}
        onValueChange={onChange}
        placeholder={partner?.name || `Select ${label.toLowerCase()}`}
        emptyMessage={`No ${label.toLowerCase()} found.`}
        disabled={disabled}
        className="border-none bg-transparent hover:bg-muted/50 focus:bg-muted"
        keyField="_id"
        labelField="name"
        secondaryField="partyType"
        onAddClick={type === "customer" ? onAddCustomer : undefined}
        addButtonLabel="Add customer"
      />
      {missing.length > 0 && (
        <span role="alert" className="block px-3 text-[11px] text-(--negative-text)">
          The {missing.map((t) => PARTY_LABEL[t].toLowerCase()).join(" and ")} list did not load. Close and open the entry to try again.
        </span>
      )}
    </div>
  );
}

/** JRN-02: the switch is fixed on while a line's account takes manual entries only as adjustments. */
export function AdjustmentFields({ on, required, reason, disabled, onToggle, onReason }: {
  on: boolean;
  required: boolean;
  reason: string;
  disabled?: boolean;
  onToggle: (on: boolean) => void;
  onReason: (reason: string) => void;
}) {
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <Switch id="journal-adjustment" checked={on} disabled={disabled || required} onCheckedChange={onToggle} aria-describedby="journal-adjustment-help" />
        <Label htmlFor="journal-adjustment" className="text-sm">Adjustment</Label>
        <span id="journal-adjustment-help" className="text-xs text-muted-foreground">
          {required ? "On, because an account here is normally kept by its own screen (bills, invoices, tax or assets)." : "Turn on when this entry corrects an earlier balance."}
        </span>
      </div>
      {on && (
        <div className="space-y-1.5">
          <Label htmlFor="journal-adjustment-reason" className="text-sm">Reason (required)</Label>
          <input
            id="journal-adjustment-reason"
            className={`${inputClass} w-full font-sans`}
            value={reason}
            maxLength={500}
            required
            disabled={disabled}
            onChange={(e) => onReason(e.target.value)}
            placeholder="Why is this entry needed?"
          />
        </div>
      )}
    </div>
  );
}

/** JRN-03: what the entry does, in plain English, under its lines. */
export function JournalEffect({ lines }: { lines: EffectLine[] }) {
  const effect = journalEffect(lines);
  if (!effect.length) return null;
  return (
    <div role="status" aria-label="Effect of this entry" className={infoBannerClass}>
      <span className="font-medium text-foreground">Effect: </span>
      {effect.join(" ")}
    </div>
  );
}
