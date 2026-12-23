"use client";

import { PayrollBatchCard } from "./PayrollBatchCard";

interface PayrollListProps {
  payrolls: any[];
  flowOf: (payroll: any) => { steps: Array<{ key: string }>; nextLabel?: string };
  statusConfig: any;
  onView: (payroll: any) => void;
  onContinue: (payroll: any) => void;
  onDelete: (id: string) => void;
}

export function PayrollList({
  payrolls,
  flowOf,
  statusConfig,
  onView,
  onContinue,
  onDelete,
}: PayrollListProps) {
  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">

      {payrolls.map((payroll) => {

        const { steps, nextLabel } = flowOf(payroll);

        return (
          <PayrollBatchCard
            key={payroll._id}
            payroll={payroll}
            currentStep={steps.findIndex((step) => step.key === payroll.status)}
            totalSteps={steps.length}
            statusLabel={
              statusConfig[payroll.status]?.label ??
              payroll.status
            }
            nextAction={nextLabel}
            canContinue={Boolean(nextLabel)}
            canDelete={payroll.status === "draft"}
            onView={() => onView(payroll)}
            onContinue={() => onContinue(payroll)}
            onDelete={() => onDelete(payroll._id)}
          />
        );
      })}
    </div>
  );
}