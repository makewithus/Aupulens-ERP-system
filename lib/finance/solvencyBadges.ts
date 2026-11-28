export interface StatusBadgeSpec {
  label: string;
  className: string;
  valueClassName: string;
}

export function getWorkingCapitalBadge(workingCapital: number | null | undefined): StatusBadgeSpec {
  if (workingCapital == null) {
    return {
      label: "No data",
      className: "border-border text-muted-foreground",
      valueClassName: "text-muted-foreground",
    };
  }
  if (workingCapital < 0) {
    return {
      label: "Deficit",
      className: "border-(--negative)/40 text-(--negative-text)",
      valueClassName: "text-(--negative-text)",
    };
  }
  if (workingCapital === 0) {
    return {
      label: "Balanced",
      className: "border-border text-muted-foreground",
      valueClassName: "text-foreground",
    };
  }
  return {
    label: "Solvent",
    className: "border-(--positive)/40 text-(--positive)",
    valueClassName: "text-(--positive)",
  };
}

export function getCashRunwayBadge(cashRunway: number | null | undefined): StatusBadgeSpec {
  if (cashRunway == null) {
    return {
      label: "No data",
      className: "border-border text-muted-foreground",
      valueClassName: "text-muted-foreground",
    };
  }
  if (cashRunway < 3) {
    return {
      label: "Watch",
      className: "border-(--warning)/40 text-(--warning)",
      valueClassName: "text-(--warning)",
    };
  }
  return {
    label: "Run-Rate",
    className: "border-(--accent-purple)/40 text-(--accent-purple)",
    valueClassName: "text-(--accent-purple)",
  };
}

export function getOperatingMarginBadge(operatingMargin: number | null | undefined): StatusBadgeSpec {
  if (operatingMargin == null) {
    return {
      label: "No data",
      className: "border-border text-muted-foreground",
      valueClassName: "text-muted-foreground",
    };
  }
  if (operatingMargin > 0) {
    return {
      label: "Profitable",
      className: "border-(--positive)/40 text-(--positive)",
      valueClassName: "text-(--positive)",
    };
  }
  if (operatingMargin === 0) {
    return {
      label: "Break-even",
      className: "border-border text-muted-foreground",
      valueClassName: "text-foreground",
    };
  }
  return {
    label: "Loss",
    className: "border-(--negative)/40 text-(--negative-text)",
    valueClassName: "text-(--negative-text)",
  };
}

