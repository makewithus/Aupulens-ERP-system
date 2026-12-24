import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ModularModal } from "@/components/dashboard/ModularModal";
import BillPopupContent from "@/components/accounting/BillPopupContent";
import { InvoicePopupContent } from "@/components/accounting/InvoicePopupContent";
import { DOCUMENT_STATUS, PAYMENT_STATE } from "@/lib/constants/statuses";
import { businessDate } from "@/lib/accounting/reportDate";
import { AssistHintBar } from "@/components/finance/AssistHintBar";
import { confirmDialog } from "@/components/providers/ConfirmRoot";
import { toast } from "sonner";

interface BillsModalsProps {
  isModalOpen: boolean;
  setIsModalOpen: (open: boolean) => void;
  formData: any;
  setFormData: (data: any) => void;
  isSubmitting: boolean;
  setIsSubmitting: (submitting: boolean) => void;
  handleSubmit: (statusOverride?: string) => Promise<void>;
  load: () => Promise<void>;

  // Customer Invoice generation modal
  isInvoiceModalOpen: boolean;
  setIsInvoiceModalOpen: (open: boolean) => void;
  invoiceFormData: any;
  setInvoiceFormData: (data: any) => void;
  customers: any[];
  isSubmittingInvoice: boolean;
  handleSaveInvoice: () => Promise<void>;
}

export function BillsModals({
  isModalOpen,
  setIsModalOpen,
  formData,
  setFormData,
  isSubmitting,
  setIsSubmitting,
  handleSubmit,
  load,

  isInvoiceModalOpen,
  setIsInvoiceModalOpen,
  invoiceFormData,
  setInvoiceFormData,
  customers,
  isSubmittingInvoice,
  handleSaveInvoice,
}: BillsModalsProps) {
  const [bankAccounts, setBankAccounts] = useState<any[]>([]);
  const [paymentAccountId, setPaymentAccountId] = useState("");
  const [paymentRate, setPaymentRate] = useState("");
  const [paidDate, setPaidDate] = useState("");
  const billCurrency = String(formData?.currencyId || "INR").toUpperCase();
  // Approval posts the bill; "approved" is a bill approved before that.
  const canPay = formData?.state === DOCUMENT_STATUS.POSTED || formData?.state === DOCUMENT_STATUS.APPROVED;
  const showPayAccount =
    isModalOpen &&
    canPay &&
    formData?.paymentState === PAYMENT_STATE.IN_PAYMENT;

  useEffect(() => {
    if (!showPayAccount) return;
    let active = true;
    const isCashOrBank = (a: any) =>
      a.accountClass === "bank" || a.accountClass === "cash" || a.account_type === "asset_cash";
    fetch("/api/accounting/accounts?type=bank")
      .then((r) => r.json())
      .then(async (d) => {
        let list = (d.items || []).filter(isCashOrBank);
        // New orgs may only have seeded/locked bank or cash accounts, which ?type=bank excludes.
        if (list.length === 0) {
          const allRes = await fetch("/api/accounting/accounts");
          const allData = await allRes.json();
          list = (allData.items || []).filter(isCashOrBank);
        }
        if (!active) return;
        setBankAccounts(list);
        if (list.length > 0 && !paymentAccountId) {
          const preferred = d.defaultBankAccountId && list.some((a: any) => String(a._id) === String(d.defaultBankAccountId))
            ? String(d.defaultBankAccountId)
            : String((list.find((a: any) => a.accountClass === "bank") ?? list[0])._id);
          setPaymentAccountId(preferred);
        }
      })
      .catch(() => {});
    return () => { active = false; };
  }, [showPayAccount, paymentAccountId]);

  // A bank rate or payment date typed for one bill must not carry over to the next.
  useEffect(() => {
    setPaymentRate("");
    setPaidDate(businessDate(new Date())!);
  }, [formData?._id, isModalOpen]);

  const patchBill = async (body: any, successMessage: string) => {
    setIsSubmitting(true);
    try {
      const res = await fetch(`/api/finance/bills/${formData._id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Operation failed");
      toast.success(successMessage);
      if (json.notice) toast.warning(json.notice);
      setPaymentRate("");
      setIsModalOpen(false);
      load();
    } catch (error: any) {
      toast.error(error.message || "Operation failed");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <>
      {/* Vendor Bill Modal */}
      <ModularModal
        open={isModalOpen}
        onOpenChange={setIsModalOpen}
        title={
          formData?._id ? `Vendor Bill: ${formData.name}` : "Create Vendor Bill"
        }
        className="max-w-[1400px]"
        footer={
          <div className="flex justify-between items-center w-full px-6 py-4 bg-muted/5 border-t border-border/20">
            <div className="flex gap-2">
              {formData?.state === DOCUMENT_STATUS.DRAFT && (
                <Button
                  variant="outline"
                  className="rounded-none text-xs text-[#6CADF5] hover:bg-white/5 border border-border/40"
                  disabled={isSubmitting}
                  onClick={() => patchBill({
                    poMatchType: formData.poMatchType || "2_way",
                    poMatchStatus: "matched",
                    state: DOCUMENT_STATUS.PENDING_APPROVAL,
                  }, "PO matched. AP invoice moved to approval.")}
                >
                  Match PO & Send Approval
                </Button>
              )}

              {formData?.state === DOCUMENT_STATUS.DRAFT && (
                <Button
                  variant="outline"
                  className="rounded-none text-xs text-[#F56868] hover:bg-white/5 border border-border/40"
                  disabled={isSubmitting}
                  onClick={() => patchBill({
                    poMatchStatus: "mismatch",
                    manualReviewRequired: true,
                    discrepancyNotes: formData.discrepancyNotes || "PO mismatch flagged for manual review",
                  }, "Discrepancy logged. Sent to manual review.")}
                >
                  Mark Discrepancy
                </Button>
              )}

              {formData?.state === DOCUMENT_STATUS.PENDING_APPROVAL && (
                <Button
                  variant="outline"
                  className="rounded-none text-xs text-[#8AE06C] hover:bg-white/5 border border-border/40"
                  disabled={isSubmitting}
                  onClick={() => patchBill({ state: DOCUMENT_STATUS.APPROVED }, "Bill approved and posted")}
                >
                  Approve
                </Button>
              )}

              {canPay &&
                (formData?.paymentState || PAYMENT_STATE.NOT_PAID) === PAYMENT_STATE.NOT_PAID && (
                  <Button
                    variant="outline"
                    className="rounded-none text-xs text-[#6CADF5] hover:bg-white/5 border border-border/40"
                    disabled={isSubmitting}
                    onClick={() => patchBill({
                      paymentState: PAYMENT_STATE.IN_PAYMENT,
                      paymentScheduledDate: formData.paymentScheduledDate || formData.dueDate || new Date(),
                    }, "Payment scheduled")}
                  >
                    Schedule Payment
                  </Button>
                )}

              {canPay &&
                formData?.paymentState === PAYMENT_STATE.IN_PAYMENT && (
                  <div className="flex items-center gap-2">
                    <Select value={paymentAccountId} onValueChange={setPaymentAccountId}>
                      <SelectTrigger className="h-9 w-48 rounded-none border-border/40 text-xs font-mono" aria-label="Payment bank or cash account">
                        <SelectValue placeholder="Select bank/cash" />
                      </SelectTrigger>
                      <SelectContent>
                        {bankAccounts.map((acc) => (
                          <SelectItem key={acc._id} value={String(acc._id)}>
                            {acc.name || acc.accountName}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Input
                      type="date"
                      value={paidDate}
                      onChange={(e) => setPaidDate(e.target.value)}
                      aria-label="Payment date"
                      className="h-9 w-40 rounded-none border-border/40 text-xs font-mono"
                    />
                    {billCurrency !== "INR" && (
                      <Input
                        type="number"
                        min="0"
                        step="any"
                        value={paymentRate}
                        onChange={(e) => setPaymentRate(e.target.value)}
                        placeholder={`Bank rate (bill: ${formData.exchangeRate ?? "none"})`}
                        aria-label={`Rupees per ${billCurrency} charged by the bank`}
                        className="h-9 w-44 rounded-none border-border/40 text-xs font-mono"
                      />
                    )}
                    <Button
                      variant="outline"
                      className="rounded-none text-xs text-[#8AE06C] hover:bg-white/5 border border-border/40"
                      disabled={isSubmitting || !paymentAccountId || !paidDate || (billCurrency !== "INR" && !(Number(paymentRate) > 0))}
                      onClick={() => patchBill({
                        paymentState: PAYMENT_STATE.PAID,
                        paidDate,
                        paymentAccountId,
                        ...(billCurrency !== "INR" ? { paymentRate: Number(paymentRate) } : {}),
                      }, "Payment executed")}
                    >
                      Execute Payment
                    </Button>
                  </div>
                )}

              {formData?.state === DOCUMENT_STATUS.APPROVED && (
                <Button
                  variant="outline"
                  className="rounded-none text-xs text-[#8AE06C] hover:bg-white/5 border border-border/40"
                  disabled={isSubmitting}
                  onClick={() => handleSubmit(DOCUMENT_STATUS.POSTED)}
                >
                  Post to GL
                </Button>
              )}

              {formData?.state === DOCUMENT_STATUS.POSTED &&
                Number(formData?.amountResidual) === Number(formData?.amountTotal) && (
                  <Button
                    variant="outline"
                    className="rounded-none text-xs text-[#F56868] hover:bg-white/5 border border-border/40"
                    disabled={isSubmitting}
                    onClick={async () => {
                      if (await confirmDialog({ title: "Cancel this bill?", description: "Its journal is reversed today." }))
                        patchBill({ state: DOCUMENT_STATUS.CANCELLED }, "Bill cancelled and its journal reversed");
                    }}
                  >
                    Cancel Bill
                  </Button>
                )}
            </div>

            <div className="flex gap-3">
              <Button
                variant="outline"
                onClick={() => setIsModalOpen(false)}
                className="rounded-none text-xs"
              >
                {formData?.state === DOCUMENT_STATUS.POSTED ? "Close" : "Discard"}
              </Button>
              {formData?.state === DOCUMENT_STATUS.DRAFT && (
                <Button
                  onClick={() => handleSubmit()}
                  disabled={isSubmitting}
                  className="bg-tertiary text-primary hover:bg-muted border border-secondary rounded-none text-xs px-6"
                >
                  {isSubmitting
                    ? "Saving..."
                    : formData?._id
                      ? "Update Draft"
                      : "Save Record"}
                </Button>
              )}
            </div>
          </div>
        }
      >
        {formData && (
          <>
            <AssistHintBar
              form="bill"
              enabled={formData.state === DOCUMENT_STATUS.DRAFT}
              vendorId={typeof formData.vendorId === "string" ? formData.vendorId : formData.vendorId?._id}
              vendorName={formData.vendorName || formData.partnerId?.header?.name}
              description={formData.invoiceLines?.[0]?.name || formData.ref || formData.name}
              amount={Number(formData.amountTotal) || undefined}
              onApply={(s) => {
                const existingLines = Array.isArray(formData.invoiceLines) ? [...formData.invoiceLines] : [];
                if (existingLines.length > 0) {
                  existingLines[0] = { ...existingLines[0], accountId: s.accountId };
                } else {
                  existingLines.push({ name: formData.ref || "Expense line", quantity: 1, priceUnit: 0, accountId: s.accountId });
                }
                setFormData({ ...formData, invoiceLines: existingLines });
                toast.success(`Applied ledger ${s.accountCode} ${s.accountName}`);
              }}
            />
            <BillPopupContent
              formData={formData}
              setFormData={setFormData}
              isViewOnly={formData.state !== DOCUMENT_STATUS.DRAFT}
            />
          </>
        )}
      </ModularModal>

      {/* Generate Invoice Modal */}
      <ModularModal
        open={isInvoiceModalOpen}
        onOpenChange={setIsInvoiceModalOpen}
        title="Generate Customer Invoice"
        className="max-w-[1400px]"
        footer={
          <div className="flex justify-end gap-3 px-6 py-4 bg-muted/5 border-t border-border/20 w-full">
            <Button
              variant="outline"
              onClick={() => setIsInvoiceModalOpen(false)}
              className="rounded-none text-xs"
            >
              Cancel
            </Button>
            <Button
              onClick={handleSaveInvoice}
              disabled={isSubmittingInvoice}
              className="bg-tertiary text-primary hover:bg-muted border border-secondary rounded-none text-xs px-6"
            >
              {isSubmittingInvoice ? "Saving..." : "Create Invoice"}
            </Button>
          </div>
        }
      >
        {invoiceFormData && (
          <InvoicePopupContent
            formData={invoiceFormData}
            setFormData={setInvoiceFormData}
            partners={customers}
            isViewOnly={false}
          />
        )}
      </ModularModal>
    </>
  );
}
