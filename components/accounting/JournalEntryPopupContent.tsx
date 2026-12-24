"use client";

import * as React from "react";
import {
  Plus,
  Trash2,
  Calendar as CalendarIcon,
  FileText,
  User,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { JournalReversePanel } from "@/components/accounting/JournalReversePanel";
import { JournalSentenceBox, type SentenceFill } from "@/components/accounting/JournalSentenceBox";
import { businessDate } from "@/lib/accounting/reportDate";
import { AdjustmentFields, JournalEffect, JournalPartyField, PARTY_LABEL, type PartyOption } from "@/components/accounting/JournalFormFields";
import { fillOtherSide, journalAdjustment, journalDifference, linePartyType, needsAdjustment, putDifferenceOn, reverseOnProblem, typeAmount } from "@/lib/finance/journalForm";
import { documentOffer, type MoneyKind, type MoneyPrefill } from "@/lib/finance/moneyEntryForm";
import { alertBannerClass, infoBannerClass, money } from "@/components/finance/statements/shared";
import { Switch } from "@/components/ui/switch";
import type { PartyType } from "@/lib/accounting/classes/registry";
import { SelectSearchAdd } from "@/components/dashboard/SelectSearchAdd";
import { toast } from "sonner";
import { ModularModal } from "@/components/dashboard/ModularModal";
import { CustomerPopupContent } from "@/app/sales/customers/popup/CustomerPopup";
import { Loader2, CheckCircle2, History } from "lucide-react";
import { DOCUMENT_STATUS, DocumentStatus } from "@/lib/constants/statuses";
import {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableRow,
  TableHead,
  TableCell,
} from "@/components/ui/table";

const BLANK_LINE = { accountId: "", partnerId: "", label: "", debit: 0, credit: 0 };
const RECORD_AS: Record<MoneyKind, string> = { payment_made: "Record as payment", payment_received: "Record as receipt", bank_transfer: "Record as transfer" };
const NO_PARTIES: Record<PartyType, PartyOption[]> = { customer: [], vendor: [], employee: [] };
const totalOf = (lines: any[], side: "debit" | "credit") => journalDifference(lines.map((l) => ({ debit: l[side] }))) / 100;
const idOf = (v: any) => (!v ? "" : typeof v === "string" ? v : v._id ? String(v._id) : "");

interface JournalEntryPopupContentProps {
  formData: any;
  setFormData: (data: any) => void;
  isViewOnly?: boolean;
  /** Called after a posted entry was reversed or its reversal planned; without it the panel is not shown. */
  onReversed?: () => void;
  /** Opens the payment, receipt or transfer this journal really is (JRN-07); without it nothing is offered. */
  onConvert?: (prefill: MoneyPrefill) => void;
  /** Whose "Fill the other side" choice to remember. */
  userId?: string;
}

export function JournalEntryPopupContent({
  formData,
  setFormData,
  isViewOnly = false,
  onReversed,
  onConvert,
  userId = "",
}: JournalEntryPopupContentProps) {
  const [accounts, setAccounts] = React.useState<any[]>([]);
  const [accountsLoading, setAccountsLoading] = React.useState(true);
  const [partners, setPartners] = React.useState(NO_PARTIES);
  const [failedLists, setFailedLists] = React.useState<PartyType[]>([]);

  // The Account model has two co-existing field styles (old `name`/`code`
  // vs. the newer Chart-of-Accounts-feature `accountName`/`accountCode`) —
  // normalize to one shape so every account gets a real, non-blank label in
  // the picker regardless of which style created it.
  const accountOptions = React.useMemo(
    () =>
      accounts.map((a: any) => ({
        _id: a._id,
        name: a.name || a.accountName || "(unnamed account)",
        code: a.code || a.accountCode || "",
      })),
    [accounts],
  );

  const classById = React.useMemo(() => new Map(accounts.map((a: any) => [String(a._id), a.accountClass])), [accounts]);
  const classOf = (account: any) => classById.get(idOf(account)) ?? account?.accountClass;

  const adjustment = journalAdjustment(formData);
  const adjustmentRequired = (formData.lineIds || []).some((l: any) => needsAdjustment(classOf(l.accountId)));
  const switchedOnHere = React.useRef(false);
  React.useEffect(() => {
    if (isViewOnly) return;
    if (adjustmentRequired && !adjustment.isAdjustment) {
      switchedOnHere.current = true;
      setFormData((prev: any) => ({ ...prev, isAdjustment: true }));
    } else if (!adjustmentRequired && switchedOnHere.current) {
      switchedOnHere.current = false;
      if (!adjustment.reason) setFormData((prev: any) => ({ ...prev, isAdjustment: false }));
    }
  }, [adjustmentRequired, adjustment.isAdjustment, isViewOnly]);

  // JRN-06. shortcut: the choice is kept in this browser per person; move it to the server when user preferences are stored there.
  const fillKey = `journal-fill-other-side:${userId}`;
  const [fillOn, setFillOn] = React.useState(true);
  const [activeLine, setActiveLine] = React.useState(-1);
  React.useEffect(() => {
    try {
      setFillOn(localStorage.getItem(fillKey) !== "off");
    } catch {
      // storage blocked: the switch works for this visit
    }
  }, [fillKey]);
  const [keptAsJournal, setKeptAsJournal] = React.useState(false);

  // Partner Create State
  const [isPartnerModalOpen, setIsPartnerModalOpen] = React.useState(false);
  const [activePartnerTab, setActivePartnerTab] = React.useState("address");
  const [isSubmittingPartner, setIsSubmittingPartner] = React.useState(false);
  const [partnerFormData, setPartnerFormData] = React.useState({
    header: { name: "", is_company: true, parent_id: "" },
    contact_details: { email: "", phone: "", mobile: "", website: "" },
    address_tab: {
      type: "contact",
      street: "",
      street2: "",
      city: "",
      zip: "",
    },
    sales_purchase_tab: { user_id: "default" },
    accounting_tab: {
      property_account_receivable_id: "",
      property_account_payable_id: "",
    },
  });

  React.useEffect(() => {
    fetchAccounts();
    fetchPartners();
  }, []);

  // ACC-06: dry-run the posting guard while the user edits, so rule results show before submit.
  type RuleFinding = { rule: string; line: number | null; message: string; fix?: string };
  const [ruleCheck, setRuleCheck] = React.useState<{ violations: RuleFinding[]; flags: RuleFinding[] } | null>(null);
  const checkKey = JSON.stringify([formData._id, formData.header?.date, formData.header?.ref, formData.voucherType, adjustment, (formData.lineIds || []).map((l: any) => [idOf(l.accountId), idOf(l.partnerId), l.debit, l.credit])]);
  React.useEffect(() => {
    const lines = formData.lineIds || [];
    if (isViewOnly || !lines.some((l: any) => idOf(l.accountId))) {
      setRuleCheck(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const res = await fetch("/api/finance/journal-entries/check", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            id: formData._id || undefined,
            header: { date: formData.header?.date, ref: formData.header?.ref },
            voucherType: formData.voucherType,
            isAdjustment: adjustment.isAdjustment,
            adjustmentReason: adjustment.reason,
            lineIds: lines.map((l: any) => ({ ...l, accountId: idOf(l.accountId), partnerId: idOf(l.partnerId) })),
          }),
        });
        if (res.ok) setRuleCheck(await res.json());
      } catch {
        // the check is advisory; saving runs the same guard
      }
    }, 600);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [checkKey, isViewOnly]);
  const findingsFor = (line: number | null) => ({
    errors: (ruleCheck?.violations || []).filter((v) => v.line === line),
    warnings: (ruleCheck?.flags || []).filter((v) => v.line === line),
  });
  const ruleMessages = (line: number | null) => {
    const { errors, warnings } = findingsFor(line);
    if (!errors.length && !warnings.length) return null;
    return (
      <div className="space-y-0.5 text-xs" role="status">
        {errors.map((v, i) => (
          <p key={`e${i}`} className="text-(--negative-text)">{v.message}{v.fix ? ` ${v.fix}` : ""}</p>
        ))}
        {warnings.map((v, i) => (
          <p key={`w${i}`} className="text-(--warning)">Needs review: {v.message}{v.fix ? ` ${v.fix}` : ""}</p>
        ))}
      </div>
    );
  };

  const fetchAccounts = async () => {
    setAccountsLoading(true);
    try {
      const res = await fetch("/api/accounting/accounts");
      const data = await res.json();
      setAccounts(data.items || []);
    } catch (error) {
      console.error("Error fetching accounts:", error);
    } finally {
      setAccountsLoading(false);
    }
  };

  const fetchPartners = async () => {
    const failed: PartyType[] = [];
    const lists = { ...NO_PARTIES };
    await Promise.all(
      (Object.keys(PARTY_LABEL) as PartyType[]).map(async (type) => {
        try {
          const res = await fetch(`/api/finance/opening-balances/parties?type=${type}&all=1`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const data = await res.json();
          lists[type] = (data.parties || []).map((p: { id: string; name: string }) => ({ _id: p.id, name: p.name, partyType: PARTY_LABEL[type] }));
        } catch {
          failed.push(type);
        }
      }),
    );
    setPartners(lists);
    setFailedLists(failed);
  };

  const handleSavePartner = async (status: DocumentStatus) => {
    if (!partnerFormData.header.name) {
      toast.error("Customer name is required");
      return;
    }
    setIsSubmittingPartner(true);
    try {
      const res = await fetch("/api/sales/customers", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...partnerFormData, status }),
      });
      if (!res.ok) throw new Error("Failed to create partner");
      const created = await res.json();
      toast.success("Customer created");
      await fetchPartners();
      setIsPartnerModalOpen(false);
      return created;
    } catch (error: any) {
      toast.error(error.message || "Failed to create partner");
      return null;
    } finally {
      setIsSubmittingPartner(false);
    }
  };

  const addLine = () => {
    setLines([...(formData.lineIds || []), { ...BLANK_LINE }]);
  };

  const removeLine = (index: number) => {
    const lines = [...formData.lineIds];
    lines.splice(index, 1);
    setLines(lines);
  };

  const updateLine = (index: number, field: string, value: any) => {
    const lines = [...formData.lineIds];
    const before = lines[index];
    lines[index] = field === "debit" || field === "credit" ? typeAmount(before, field, value) : { ...before, [field]: value };
    // A party picked for the old account must not travel unseen to one that takes another party, or none.
    if (field === "accountId" && linePartyType(classOf(value)) !== linePartyType(classOf(before.accountId))) lines[index].partnerId = "";
    setLines(lines);
  };

  /** Every change to the lines goes through here, so the Auto amount and the totals follow it. */
  const setLines = (typed: any[], fill = fillOn) => {
    const lines = fillOtherSide(typed, fill, (l) => classOf(l.accountId));
    const totalDebit = totalOf(lines, "debit");
    const totalCredit = totalOf(lines, "credit");

    setFormData((prev: any) => ({
      ...prev,
      lineIds: lines,
      totals: {
        ...prev.totals,
        amountUntaxed: totalDebit, // Usually debit side or something
        amountTotal: totalDebit,
      },
      // We also store these for UI validation if needed
      totalDebit,
      totalCredit,
    }));
  };

  const toggleFill = (on: boolean) => {
    setFillOn(on);
    try {
      localStorage.setItem(fillKey, on ? "on" : "off");
    } catch {
      // storage blocked: the switch works for this visit
    }
    // Turned off, what was filled stays as an ordinary amount.
    setLines(on ? formData.lineIds || [] : (formData.lineIds || []).map((l: any) => ({ ...l, auto: undefined })), on);
  };

  const applySentence = (fill: SentenceFill) => {
    setFormData((prev: any) => ({
      ...prev,
      header: { ...prev.header, date: fill.date },
      reverseOn: fill.reverseOn ?? "",
    }));
    setLines(fill.lineIds.map((l) => (linePartyType(classOf(l.accountId)) === null ? { ...l, partnerId: "" } : l)));
  };
  const nameOfParty = (l: any) => l.partnerId?.name || Object.values(partners).flat().find((p) => p._id === idOf(l.partnerId))?.name;
  const effectLines = (formData.lineIds || []).map((l: any) => ({
    name: accountOptions.find((a) => a._id === idOf(l.accountId))?.name || l.accountId?.accountName || l.accountId?.name || "",
    accountClass: classOf(l.accountId), party: nameOfParty(l), debit: l.debit, credit: l.credit,
  }));
  const lineList: any[] = formData.lineIds || [];
  const difference = journalDifference(lineList);
  const differenceLine = activeLine >= 0 && activeLine < lineList.length ? activeLine : lineList.length - 1;
  const offer = !isViewOnly && onConvert && !keptAsJournal && !adjustment.reason
    ? documentOffer(lineList.map((l) => ({ accountId: idOf(l.accountId), accountClass: classOf(l.accountId), partnerId: idOf(l.partnerId), debit: l.debit, credit: l.credit })))
    : null;
  const keepAsAdjustment = () => {
    setKeptAsJournal(true);
    setFormData((prev: any) => ({ ...prev, isAdjustment: true }));
  };
  const reverseProblem = formData.reverseOn && !isViewOnly ? reverseOnProblem(formData.reverseOn, formData.header?.date || new Date()) : null;

  const onAddAccount = async (newAcc: any) => {
    try {
      const res = await fetch("/api/accounting/accounts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(newAcc),
      });
      if (!res.ok) {
        const errData = await res.json();
        throw new Error(errData.error || "Failed to create account");
      }
      const data = await res.json();
      const created = data.account;
      await fetchAccounts();
      return created;
    } catch (error: any) {
      toast.error(error.message);
      return null;
    }
  };

  return (
    <div className="space-y-8 py-4 max-h-[70vh] overflow-y-auto px-1">
      {!isViewOnly && <JournalSentenceBox onFill={applySentence} />}
      {formData.status === "posted" && onReversed && <JournalReversePanel key={formData._id} entry={formData} onDone={onReversed} />}

      {/* Header Info */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        <div className="space-y-2">
          <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
            <FileText className="h-3 w-3" /> Entry Name
          </Label>
          <Input
            value={formData.header?.name || ""}
            onChange={(e) =>
              setFormData({
                ...formData,
                header: { ...formData.header, name: e.target.value },
              })
            }
            placeholder="e.g. MISC/2026/001"
            disabled={isViewOnly}
            className="rounded-none border-t-0 border-x-0 border-b-2 bg-transparent focus-visible:ring-0 px-0 h-9 font-medium"
          />
        </div>

        <div className="space-y-2">
          <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
            <CalendarIcon className="h-3 w-3" /> Date
          </Label>
          <Input
            type="date"
            value={
              formData.header?.date
                ? businessDate(formData.header.date) ?? ""
                : ""
            }
            onChange={(e) =>
              setFormData({
                ...formData,
                header: { ...formData.header, date: e.target.value },
              })
            }
            disabled={isViewOnly}
            className="rounded-none border-t-0 border-x-0 border-b-2 bg-transparent focus-visible:ring-0 px-0 h-9"
          />
        </div>

        <div className="space-y-2">
          <Label className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
            <FileText className="h-3 w-3" /> Reference
          </Label>
          <Input
            value={formData.header?.ref || ""}
            onChange={(e) =>
              setFormData({
                ...formData,
                header: { ...formData.header, ref: e.target.value },
              })
            }
            placeholder="SaleOrder or Bill ID"
            disabled={isViewOnly}
            className="rounded-none border-t-0 border-x-0 border-b-2 bg-transparent focus-visible:ring-0 px-0 h-9"
          />
        </div>

        {!isViewOnly && (
          <div className="space-y-2">
            <Label htmlFor="journal-reverse-on" className="text-xs font-bold uppercase tracking-wider text-muted-foreground flex items-center gap-2">
              <CalendarIcon className="h-3 w-3" /> Reverse on (optional)
            </Label>
            <Input
              id="journal-reverse-on"
              type="date"
              value={formData.reverseOn || ""}
              onChange={(e) => setFormData({ ...formData, reverseOn: e.target.value })}
              aria-invalid={Boolean(reverseProblem)}
              className="rounded-none border-t-0 border-x-0 border-b-2 bg-transparent focus-visible:ring-0 px-0 h-9"
            />
            {reverseProblem && <p role="alert" className="text-xs text-(--negative-text)">{reverseProblem}</p>}
          </div>
        )}
      </div>

      {/* Journal Lines */}
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-sm font-black uppercase tracking-widest text-primary flex items-center gap-2">
            <Plus className="h-4 w-4" /> Journal Items
          </h3>
          {!isViewOnly && (
            <div className="flex flex-wrap items-center gap-4">
              <div className="flex items-center gap-2">
                <Switch id="journal-fill-other-side" checked={fillOn} onCheckedChange={toggleFill} />
                <Label htmlFor="journal-fill-other-side" className="text-sm">Fill the other side</Label>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={addLine}
                className="text-blue-600 hover:text-blue-700 hover:bg-blue-50"
              >
                <Plus className="h-4 w-4 mr-1" /> Add a line
              </Button>
            </div>
          )}
        </div>

        <div className="border border-border/40 overflow-hidden overflow-x-auto w-full shadow-sm">
          <Table className="min-w-[700px] w-full text-sm">
            <TableHeader className="bg-muted/50 border-b">
              <TableRow className="text-[10px] uppercase font-bold tracking-widest text-muted-foreground text-left">
                <TableHead className="px-4 py-3 min-w-[200px]">Account</TableHead>
                <TableHead className="px-4 py-3 min-w-[200px]">Party</TableHead>
                <TableHead className="px-4 py-3 min-w-[200px]">Label</TableHead>
                <TableHead className="px-4 py-3 text-right w-[120px]">Debit</TableHead>
                <TableHead className="px-4 py-3 text-right w-[120px]">Credit</TableHead>
                {!isViewOnly && <TableHead className="px-4 py-3 w-[50px]"></TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody className="divide-y">
              {(formData.lineIds || []).map((line: any, idx: number) => (
                <React.Fragment key={idx}>
                <TableRow
                  className="group hover:bg-muted/20 transition-colors"
                >
                  <TableCell className="px-2 py-2">
                    <SelectSearchAdd
                      items={accountOptions}
                      value={idOf(line.accountId)}
                      onValueChange={(v) => updateLine(idx, "accountId", v)}
                      placeholder={accountsLoading ? "Loading accounts..." : "Select Account"}
                      disabled={accountsLoading || isViewOnly}
                      onAdd={onAddAccount}
                      dialogTitle="Create New Account"
                      className="border-none bg-transparent hover:bg-muted/50 focus:bg-muted"
                      keyField="_id"
                      labelField="name"
                      secondaryField="code"
                    />
                  </TableCell>
                  <TableCell className="px-2 py-2">
                    <JournalPartyField
                      hasAccount={Boolean(idOf(line.accountId))}
                      accountClass={classOf(line.accountId)}
                      partner={line.partnerId}
                      options={partners}
                      failed={failedLists}
                      disabled={isViewOnly || accountsLoading}
                      onChange={(v) => updateLine(idx, "partnerId", v)}
                      onAddCustomer={() => {
                        setPartnerFormData({
                          header: { name: "", is_company: true, parent_id: "" },
                          contact_details: {
                            email: "",
                            phone: "",
                            mobile: "",
                            website: "",
                          },
                          address_tab: {
                            type: "contact",
                            street: "",
                            street2: "",
                            city: "",
                            zip: "",
                          },
                          sales_purchase_tab: { user_id: "default" },
                          accounting_tab: {
                            property_account_receivable_id: "",
                            property_account_payable_id: "",
                          },
                        });
                        setIsPartnerModalOpen(true);
                      }}
                    />
                  </TableCell>
                  <TableCell className="px-2 py-2">
                    <Input
                      value={line.label || ""}
                      onChange={(e) => updateLine(idx, "label", e.target.value)}
                      placeholder="Description"
                      disabled={isViewOnly}
                      className="border-none shadow-none focus-visible:ring-0 bg-transparent"
                    />
                  </TableCell>
                  <TableCell className="px-2 py-2">
                    <Input
                      type="number"
                      value={line.debit || ""}
                      aria-label={`Debit, line ${idx + 1}${line.auto === "debit" ? ", filled automatically" : ""}`}
                      onFocus={(e) => {
                        setActiveLine(idx);
                        if (line.auto) e.target.select();
                      }}
                      onChange={(e) => updateLine(idx, "debit", parseFloat(e.target.value) || 0)}
                      disabled={isViewOnly}
                      placeholder="0.00"
                      className="border-none shadow-none focus-visible:ring-0 bg-transparent text-right font-mono placeholder:text-muted-foreground/40 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                    />
                    {line.auto === "debit" && <span className="block pr-3 text-right text-[11px] text-muted-foreground">Auto</span>}
                  </TableCell>
                  <TableCell className="px-2 py-2">
                    <Input
                      type="number"
                      value={line.credit || ""}
                      aria-label={`Credit, line ${idx + 1}${line.auto === "credit" ? ", filled automatically" : ""}`}
                      onFocus={(e) => {
                        setActiveLine(idx);
                        if (line.auto) e.target.select();
                      }}
                      onChange={(e) => updateLine(idx, "credit", parseFloat(e.target.value) || 0)}
                      disabled={isViewOnly}
                      placeholder="0.00"
                      className="border-none shadow-none focus-visible:ring-0 bg-transparent text-right font-mono placeholder:text-muted-foreground/40 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                    />
                    {line.auto === "credit" && <span className="block pr-3 text-right text-[11px] text-muted-foreground">Auto</span>}
                  </TableCell>
                  {!isViewOnly && (
                    <TableCell className="px-2 py-2 text-center">
                      <Button
                        variant="ghost"
                        size="icon"
                        onClick={() => removeLine(idx)}
                        className="h-8 w-8 text-muted-foreground hover:text-red-600 opacity-0 group-hover:opacity-100 transition-opacity"
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </TableCell>
                  )}
                </TableRow>
                {!isViewOnly && difference !== 0 && idx === differenceLine && (
                  <TableRow className="border-none">
                    <TableCell colSpan={6} className="px-4 pt-0 pb-2">
                      <div role="status" className={`${alertBannerClass} flex flex-wrap items-center gap-3`}>
                        <span>{difference > 0 ? "Credits" : "Debits"} are short by ₹{money(Math.abs(difference))}. You can save a draft, but not post it.</span>
                        <Button type="button" size="sm" variant="outline" className="rounded-none" onClick={() => setLines(putDifferenceOn(lineList, idx))}>Put it on this line</Button>
                        <Button type="button" size="sm" variant="outline" className="rounded-none" onClick={() => setLines(putDifferenceOn([...lineList, { ...BLANK_LINE }], lineList.length))}>Add a line for it</Button>
                      </div>
                    </TableCell>
                  </TableRow>
                )}
                {(findingsFor(idx + 1).errors.length > 0 || findingsFor(idx + 1).warnings.length > 0) && (
                  <TableRow className="border-none">
                    <TableCell colSpan={isViewOnly ? 5 : 6} className="px-4 pt-0 pb-2">
                      {ruleMessages(idx + 1)}
                    </TableCell>
                  </TableRow>
                )}
                </React.Fragment>
              ))}
            </TableBody>
            {formData.lineIds?.length > 0 && (
              <TableFooter className="bg-muted/30 font-bold border-t">
                <TableRow>
                  <TableCell
                    colSpan={3}
                    className="px-6 py-4 text-right uppercase tracking-widest text-[10px] text-muted-foreground"
                  >
                    Totals
                  </TableCell>
                  <TableCell className="px-4 py-4 text-right font-mono text-base border-l">
                    ₹{money(totalOf(lineList, "debit") * 100)}
                  </TableCell>
                  <TableCell className="px-4 py-4 text-right font-mono text-base border-l">
                    ₹{money(totalOf(lineList, "credit") * 100)}
                  </TableCell>
                  {!isViewOnly && <TableCell></TableCell>}
                </TableRow>
              </TableFooter>
            )}
          </Table>
        </div>

        <JournalEffect lines={effectLines} />

        {offer && (
          <div role="status" className={`${infoBannerClass} flex flex-wrap items-center gap-3`}>
            <span>
              {"refund" in offer
                ? `This is a refund ${offer.refund === "vendor" ? "from a vendor" : "to a customer"}. There is no refund screen yet, so keep it as an adjustment and give the reason.`
                : offer.kind === "bank_transfer"
                  ? "This only moves money between your own accounts. Record it as a bank transfer?"
                  : `This looks like a ${offer.kind === "payment_made" ? "payment" : "receipt"}. Record it as one, so it settles the open ${offer.kind === "payment_made" ? "bills" : "invoices"}?`}
            </span>
            {!("refund" in offer) && (
              <Button
                type="button" size="sm" className="rounded-none"
                onClick={() => onConvert!({ ...offer, date: businessDate(formData.header?.date) ?? undefined, reference: formData.header?.ref || undefined, replacesJournalId: formData._id ? String(formData._id) : undefined })}
              >
                {RECORD_AS[offer.kind]}
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" className="rounded-none" onClick={keepAsAdjustment}>Keep as adjustment</Button>
          </div>
        )}

        <AdjustmentFields
          on={adjustmentRequired || adjustment.isAdjustment}
          required={adjustmentRequired}
          reason={formData.isAdjustment ? formData.adjustmentReason ?? "" : adjustment.reason}
          disabled={isViewOnly}
          onToggle={(on) => setFormData((prev: any) => ({ ...prev, isAdjustment: on }))}
          onReason={(reason) => setFormData((prev: any) => ({ ...prev, isAdjustment: true, adjustmentReason: reason }))}
        />

        {ruleMessages(null)}

      </div>

      <ModularModal
        open={isPartnerModalOpen}
        onOpenChange={setIsPartnerModalOpen}
        title="New customer"
        description="Add a customer to your records."
        className="max-w-[95vw] sm:max-w-[70vw] w-full"
        footer={
          <div className="flex gap-2">
            <Button
              variant="outline"
              onClick={() => handleSavePartner(DOCUMENT_STATUS.DRAFT)}
              disabled={isSubmittingPartner}
            >
              <History className="h-4 w-4 mr-2" /> Save as Draft
            </Button>
            <Button
              onClick={() => handleSavePartner(DOCUMENT_STATUS.POSTED)}
              disabled={isSubmittingPartner}
            >
              {isSubmittingPartner ? (
                <Loader2 className="h-4 w-4 animate-spin mr-2" />
              ) : (
                <CheckCircle2 className="h-4 w-4 mr-2" />
              )}
              Create customer
            </Button>
          </div>
        }
      >
        <div className="max-h-[60vh] overflow-y-auto pr-2">
          <CustomerPopupContent
            formData={partnerFormData}
            setFormData={setPartnerFormData}
            activeTab={activePartnerTab}
            setActiveTab={setActivePartnerTab}
            isViewOnly={false}
            accounts={accounts}
            handleCreateAccount={onAddAccount}
            data={partners.customer}
          />
        </div>
      </ModularModal>
    </div>
  );
}
