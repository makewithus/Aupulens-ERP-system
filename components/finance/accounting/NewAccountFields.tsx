"use client";

import { useId } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { AccountSuggestion, codeFor } from "./AccountSuggestion";

export interface NewAccount {
  code: string;
  name: string;
  account_type?: string;
  /** Set when a suggestion is accepted; it replaces account_type until a type is picked by hand. */
  accountClass?: string;
  [key: string]: unknown;
}

const TYPES: Array<[string, string]> = [
  ["income", "Income"], ["income_other", "Other Income"], ["expense", "Expense"], ["expense_depreciation", "Depreciation"],
  ["expense_direct_cost", "Direct Cost"], ["asset_receivable", "Receivable"], ["asset_cash", "Cash"], ["asset_current", "Current Asset"],
  ["asset_non_current", "Non-current Asset"], ["asset_prepayments", "Prepayments"], ["asset_fixed", "Fixed Asset"],
  ["liability_payable", "Payable"], ["liability_credit_card", "Credit Card"], ["liability_current", "Current Liability"],
  ["liability_non_current", "Non-current Liability"], ["equity", "Equity"], ["equity_unaffected", "Current Year Earnings"], ["off_balance", "Off-Balance Sheet"],
];

/** The fields of every "add account" pop-up outside the Chart of Accounts screen, with the COA-20 suggestion. */
export function NewAccountFields({ value, onChange, onUseExisting }: { value: NewAccount; onChange: (next: NewAccount) => void; onUseExisting?: (id: string) => boolean | void }) {
  const id = useId();
  return (
    <div className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor={`${id}-name`}>Account Name *</Label>
        <Input id={`${id}-name`} value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} placeholder="e.g. Internet charges" />
      </div>
      <AccountSuggestion
        name={value.name}
        onUseExisting={onUseExisting}
        onPick={(c) => onChange({ ...value, accountClass: c.accountClass, account_type: undefined, code: codeFor(value.code, c, getAccountClass(c.accountClass).codeBlocks) })}
      />
      <div className="space-y-2">
        <Label htmlFor={`${id}-code`}>Account Code *</Label>
        <Input id={`${id}-code`} value={value.code} onChange={(e) => onChange({ ...value, code: e.target.value })} placeholder="e.g. 611020" />
      </div>
      <div className="space-y-2">
        <Label htmlFor={`${id}-type`}>Account Type</Label>
        <Select value={value.account_type ?? ""} onValueChange={(v) => onChange({ ...value, account_type: v, accountClass: undefined })}>
          <SelectTrigger id={`${id}-type`}>
            <SelectValue placeholder={value.accountClass ? getAccountClass(value.accountClass)?.label : "Select type"} />
          </SelectTrigger>
          <SelectContent className="z-[70]">
            {TYPES.map(([key, label]) => <SelectItem key={key} value={key}>{label}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
