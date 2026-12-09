"use client";

import { useEffect, useState } from "react";
import { Check, ChevronsUpDown, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";
import { cachedFetch } from "@/lib/api/cachedFetch";
import { getAccountClass } from "@/lib/accounting/classes/registry";
import { drCr } from "@/components/finance/statements/shared";

export interface PickerAccount {
  _id: string;
  accountName?: string;
  name?: string;
  accountCode?: string;
  code?: string;
}

const accName = (a?: PickerAccount) => a?.accountName || a?.name || "";
const accCode = (a?: PickerAccount) => a?.accountCode || a?.code || "";

type PickerBalance = { closingMinor: number; accountClass: string | null };
/**
 * COA-07 (§67.4): the picker shows each account's current balance and its class ("what it is used for").
 * Loaded once the picker opens, from the balances API (all dates); silent if the user cannot read balances.
 */
function useBalances(open: boolean) {
  const [balances, setBalances] = useState<Map<string, PickerBalance> | null>(null);
  useEffect(() => {
    if (!open || balances) return;
    let live = true;
    cachedFetch("/api/finance/accounting/accounts/balances?range=all&includeInactive=1")
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => {
        if (live && body?.accounts) setBalances(new Map(body.accounts.map((a: any) => [a.id, { closingMinor: a.closingMinor, accountClass: a.accountClass }])));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [open, balances]);
  return balances;
}

function BalanceHint({ b }: { b?: PickerBalance }) {
  if (!b) return null;
  const cls = b.accountClass ? getAccountClass(b.accountClass)?.label : null;
  return (
    <span className="ml-auto pl-2 text-xs text-muted-foreground tabular-nums whitespace-nowrap">
      {cls ? `${cls} · ` : ""}{drCr(b.closingMinor)}
    </span>
  );
}

export function AccountPicker({
  accounts,
  value,
  onChange,
  placeholder = "Select an account",
  className,
}: {
  accounts: PickerAccount[];
  value?: string;
  onChange: (id: string) => void;
  placeholder?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const selected = accounts.find((a) => a._id === value);
  const balances = useBalances(open);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          role="combobox"
          aria-expanded={open}
          className={cn("w-full justify-between font-normal", className)}
        >
          <span className={cn("truncate", !selected && "text-muted-foreground")}>
            {selected ? `${accName(selected)}${accCode(selected) ? ` (${accCode(selected)})` : ""}` : placeholder}
          </span>
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[--radix-popover-trigger-width] p-0">
        <Command>
          <CommandInput placeholder="Search accounts..." />
          <CommandList>
            <CommandEmpty>No account found.</CommandEmpty>
            <CommandGroup>
              {accounts.map((a) => (
                <CommandItem
                  key={a._id}
                  value={`${accName(a)} ${accCode(a)}`}
                  onSelect={() => {
                    onChange(a._id);
                    setOpen(false);
                  }}
                >
                  <Check className={cn("mr-2 h-4 w-4", value === a._id ? "opacity-100" : "opacity-0")} />
                  {accName(a)} {accCode(a) ? <span className="text-muted-foreground ml-1">({accCode(a)})</span> : null}
                  <BalanceHint b={balances?.get(a._id)} />
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export function MultiAccountPicker({
  accounts,
  value,
  onChange,
  placeholder = "None",
  className,
}: {
  accounts: PickerAccount[];
  value: string[];
  onChange: (ids: string[]) => void;
  placeholder?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const selected = accounts.filter((a) => value.includes(a._id));

  const toggle = (id: string) => {
    if (value.includes(id)) onChange(value.filter((v) => v !== id));
    else onChange([...value, id]);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" role="combobox" aria-expanded={open} className={cn("w-full justify-between font-normal h-auto min-h-9", className)}>
          {selected.length === 0 ? (
            <span className="text-muted-foreground">{placeholder}</span>
          ) : (
            <div className="flex flex-wrap gap-1 py-1">
              {selected.map((a) => (
                <span
                  key={a._id}
                  className="inline-flex items-center gap-1 bg-muted px-2 py-0.5 rounded text-xs"
                  onClick={(e) => {
                    e.stopPropagation();
                    toggle(a._id);
                  }}
                >
                  {accName(a)} <X className="h-3 w-3" />
                </span>
              ))}
            </div>
          )}
          <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[--radix-popover-trigger-width] p-0">
        <Command>
          <CommandInput placeholder="Search accounts..." />
          <CommandList>
            <CommandEmpty>No account found.</CommandEmpty>
            <CommandGroup>
              {accounts.map((a) => (
                <CommandItem key={a._id} value={`${accName(a)} ${accCode(a)}`} onSelect={() => toggle(a._id)}>
                  <Check className={cn("mr-2 h-4 w-4", value.includes(a._id) ? "opacity-100" : "opacity-0")} />
                  {accName(a)} {accCode(a) ? <span className="text-muted-foreground ml-1">({accCode(a)})</span> : null}
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
