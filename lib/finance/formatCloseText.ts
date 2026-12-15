/**
 * Formatting helpers for Stage 6 Close Cockpit & Finance Inbox exception strings.
 */

function formatInrValue(numStr: string): string {
  const n = Number(numStr);
  if (!Number.isFinite(n)) return numStr;
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  const formatted = abs.toLocaleString("en-IN", {
    minimumFractionDigits: Number.isInteger(abs) ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${sign}₹${formatted}`;
}

export function humanizeSnakeLabel(value?: string | null): string {
  if (!value) return "";
  const cleaned = value.trim().replace(/_/g, " ");
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

export function humanizeCloseTitle(title?: string | null): string {
  if (!title) return "";
  return title.replace(
    /:\s*([a-z]+_[a-z_]+|[a-z]+)\s*$/i,
    (_, tail: string) => `: ${humanizeSnakeLabel(tail)}`,
  );
}

export function humanizeCloseDetail(detail?: string | null): string {
  if (!detail) return "";
  let out = detail;

  out = out.replace(
    /left\s+(-?\d+(?:\.\d+)?)\s+vs\s+right\s+(-?\d+(?:\.\d+)?),\s*difference\s+(-?\d+(?:\.\d+)?)/gi,
    (_, left: string, right: string, diff: string) =>
      `Left ${formatInrValue(left)} vs Right ${formatInrValue(right)} · Difference ${formatInrValue(diff)}`,
  );

  out = out.replace(
    /tolerance\s+(-?\d+(?:\.\d+)?),\s*materiality_configured=(true|false)/gi,
    (_, tol: string, configured: string) =>
      `tolerance ${formatInrValue(tol)}, ${
        configured.toLowerCase() === "true"
          ? "materiality configured"
          : "materiality threshold not configured"
      }`,
  );

  out = out.replace(/\bconfiguration_missing\b/g, "configuration missing");
  out = out.replace(/\bhard_blocker\b/g, "hard blocker");
  out = out.replace(/\bminor_exception\b/g, "minor exception");
  out = out.replace(/\bmaterial_exception\b/g, "material exception");

  return out;
}

