"use client";

import * as React from "react";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ModularModal } from "./ModularModal";
import { NewAccountFields, type NewAccount } from "@/components/finance/accounting/NewAccountFields";
import { toast } from "sonner";

interface Item {
  value: string;
  label: string;
  code?: string;
  badge?: string;
}

interface SelectSearchAddProps {
  items: any[]; // Changed from Item[] to allow raw objects if mapping fields provide
  value?: string;
  onValueChange: (value: string) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  addButtonLabel?: string;
  dialogTitle?: string;
  onAdd?: (newItem: any) => Promise<any>;
  onAddClick?: () => void;
  className?: string;
  keyField?: string;
  labelField?: string;
  secondaryField?: string;
  badgeField?: string;
  defaultAccountType?: string;
  disabled?: boolean;
}

export function SelectSearchAdd({
  items,
  value,
  onValueChange,
  placeholder = "Select item...",
  searchPlaceholder = "Search...",
  emptyMessage = "No item found.",
  addButtonLabel = "Add New",
  dialogTitle = "Create New",
  onAdd,
  onAddClick,
  className,
  keyField = "value",
  labelField = "label",
  secondaryField = "code",
  badgeField = "badge",
  defaultAccountType = "income",
  disabled = false,
}: SelectSearchAddProps) {
  const [open, setOpen] = React.useState(false);
  const [isDialogOpen, setIsDialogOpen] = React.useState(false);
  const [isAdding, setIsAdding] = React.useState(false);

  // Helper to get field value from object path (simple version)
  const getValue = (obj: any, path: string) => {
    return path.split(".").reduce((acc, part) => acc && acc[part], obj);
  };

  const normalizedItems: Item[] = React.useMemo(() => {
    return items.map((item) => ({
      value: getValue(item, keyField),
      label: getValue(item, labelField),
      code: getValue(item, secondaryField),
      badge: getValue(item, badgeField),
    }));
  }, [items, keyField, labelField, secondaryField, badgeField]);

  // New Account State
  const [newAccount, setNewAccount] = React.useState<NewAccount>({
    code: "",
    name: "",
    account_type: defaultAccountType,
    reconcile: false,
  });

  // Sync default type if it changes
  React.useEffect(() => {
    setNewAccount((prev) => ({ ...prev, account_type: defaultAccountType }));
  }, [defaultAccountType]);

  const handleCreate = async () => {
    if (!onAdd) return;
    if (!newAccount.code || !newAccount.name) {
      toast.error("Code and Name are required");
      return;
    }
    setIsAdding(true);
    try {
      const created = await onAdd(newAccount);
      if (created) {
        setIsDialogOpen(false);
        setNewAccount({
          code: "",
          name: "",
          account_type: "income",
          reconcile: false,
        });
        // Select the newly created item
        onValueChange(created._id);
        setOpen(false);
      }
    } catch (error) {
      console.error("Error adding item:", error);
    } finally {
      setIsAdding(false);
    }
  };

  const effectiveValue = React.useMemo(() => {
    if (typeof value === "object" && value !== null) {
      return String(getValue(value, keyField) || (value as any)._id || "");
    }
    return value ? String(value) : "";
  }, [value, keyField]);

  return (
    <div className="flex flex-col gap-2">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            role="combobox"
            aria-expanded={open}
            className={cn(
              "w-full justify-between font-normal rounded-none text-foreground border-border",
              className,
            )}
            disabled={disabled}
          >
            {effectiveValue
              ? normalizedItems.find((item) => item.value === effectiveValue)
                  ?.label || placeholder
              : placeholder}
            <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        {/* The trigger can be very narrow (e.g. a borderless "Select Vendor"
            inline field). Tie the panel to the trigger width but enforce a sane
            minimum so vendor/product names stay on one readable line instead of
            wrapping and clipping. */}
        <PopoverContent className="w-(--radix-popover-trigger-width) min-w-[18rem] max-w-[90vw] p-0 rounded-none border-border shadow-xl">
          <Command className="rounded-none">
            <CommandInput placeholder={searchPlaceholder} className="h-9" />
            <CommandList className="max-h-[300px]">
              <CommandEmpty>{emptyMessage}</CommandEmpty>
              <CommandGroup>
                {normalizedItems.map((item) => (
                  <CommandItem
                    key={item.value}
                    value={`${item.code} ${item.label}`}
                    onSelect={() => {
                      onValueChange(item.value);
                      setOpen(false);
                    }}
                    className="flex items-center gap-2 py-2 cursor-pointer"
                  >
                    <Check
                      className={cn(
                        "h-4 w-4 shrink-0",
                        value === item.value ? "opacity-100" : "opacity-0",
                      )}
                    />
                    {item.code && <span className="font-medium shrink-0">{item.code}</span>}
                    <span className="min-w-0 flex-1 truncate text-foreground" title={item.label}>
                      {item.label}
                    </span>
                    {item.badge && (
                      <span className="ml-auto shrink-0 text-[10px] px-2 py-0.5 rounded-full bg-muted text-muted-foreground border">
                        {item.badge}
                      </span>
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            </CommandList>
            {(onAdd || onAddClick) && (
              <div className="border-t p-1 sticky bottom-0 bg-popover">
                <Button
                  variant="ghost"
                  className="w-full justify-start text-blue-600 hover:text-blue-700 hover:bg-blue-50 dark:hover:bg-blue-900/20 rounded-none h-9 px-2"
                  onClick={() => {
                    if (onAddClick) {
                      onAddClick();
                    } else {
                      setIsDialogOpen(true);
                    }
                  }}
                >
                  <Plus className="mr-2 h-4 w-4" />
                  {addButtonLabel}
                </Button>
              </div>
            )}
          </Command>
        </PopoverContent>
      </Popover>

      <ModularModal
        open={isDialogOpen}
        onOpenChange={setIsDialogOpen}
        title={dialogTitle}
        description="Create a new account for your chart of accounts."
        className="sm:max-w-[425px]"
        footer={
          <Button
            type="submit"
            onClick={handleCreate}
            disabled={isAdding}
            className="w-full sm:w-auto"
          >
            {isAdding ? "Creating..." : "Save Account"}
          </Button>
        }
      >
        <div className="py-4">
          <NewAccountFields
            value={newAccount}
            onChange={setNewAccount}
            onUseExisting={(id) => {
              if (!normalizedItems.some((item) => item.value === id)) return false; // the field lists only some accounts
              onValueChange(id);
              setIsDialogOpen(false);
              setOpen(false);
            }}
          />
        </div>
      </ModularModal>
    </div>
  );
}
