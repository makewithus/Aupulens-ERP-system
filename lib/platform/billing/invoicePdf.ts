import { PDFDocument, StandardFonts, rgb, PDFFont, PDFPage } from "pdf-lib";
import { IPlatformInvoice } from "@/models/platform/PlatformInvoice";

/**
 * Clean ASCII helper that gracefully transforms Unicode typographic symbols
 * (en-dash, em-dash, smart quotes, bullets) into safe PDF standard font characters.
 */
const safeText = (s: string) =>
  (s || "")
    .replace(/[\u2010-\u2015]/g, "-") // en-dash, em-dash, hyphens -> standard ASCII "-"
    .replace(/[\u2018\u2019]/g, "'") // smart single quotes -> "'"
    .replace(/[\u201C\u201D]/g, '"') // smart double quotes -> '"'
    .replace(/[\u2022\u2023\u25E6]/g, "*") // bullets -> "*"
    .replace(/[^\x20-\x7E]/g, " "); // any other non-ASCII -> space

const formatInr = (n: number) =>
  `INR ${(Number(n) || 0).toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const formatDate = (d: Date | string) => {
  const date = typeof d === "string" ? new Date(d) : d;
  return date.toLocaleDateString("en-IN", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
};

/**
 * Generates an executive, publication-grade PDF invoice buffer for Aupulens SaaS billing.
 * Implements strict vertical spacing, pixel-perfect alignment, and zero text overlaps.
 */
export async function buildPlatformInvoicePdf(
  invoice: IPlatformInvoice,
): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const W = 595.28; // Standard A4 width in points
  const H = 841.89; // Standard A4 height in points
  const M = 44; // Left/Right margin

  const page: PDFPage = pdf.addPage([W, H]);

  // Design Tokens
  const cNavy = rgb(0.08, 0.22, 0.45);
  const cDark = rgb(0.12, 0.16, 0.22);
  const cMedium = rgb(0.38, 0.44, 0.52);
  const cMuted = rgb(0.55, 0.60, 0.68);
  const cBorder = rgb(0.86, 0.89, 0.93);
  const cTableBg = rgb(0.96, 0.97, 0.99);

  // Helper: left-aligned text at explicit Y
  const drawTextAt = (
    t: string,
    x: number,
    yPos: number,
    size = 9,
    f: PDFFont = font,
    color = cDark,
  ) => {
    page.drawText(safeText(t), { x, y: yPos, size, font: f, color });
  };

  // Helper: right-aligned text at explicit Y
  const drawRightTextAt = (
    t: string,
    xRight: number,
    yPos: number,
    size = 9,
    f: PDFFont = font,
    color = cDark,
  ) => {
    const s = safeText(t);
    const textWidth = f.widthOfTextAtSize(s, size);
    page.drawText(s, { x: xRight - textWidth, y: yPos, size, font: f, color });
  };

  // -------------------------------------------------------------
  // 1. TOP BRAND ACCENT BAR
  // -------------------------------------------------------------
  page.drawRectangle({
    x: 0,
    y: H - 5,
    width: W,
    height: 5,
    color: cNavy,
  });

  // -------------------------------------------------------------
  // 2. HEADER: LOGO / BRAND (LEFT) & TAX INVOICE METADATA (RIGHT)
  // -------------------------------------------------------------
  const headerTopY = H - M - 10; // ~787 pt

  // LEFT COLUMN: Brand identity
  drawTextAt("AUPULENS ERP", M, headerTopY, 20, bold, cNavy);
  drawTextAt("Cloud Business Operating Platform", M, headerTopY - 15, 8.5, font, cMedium);
  // No configured GSTIN means the supplier particulars are unverified: never present it as a tax invoice.
  // 29AABCA1234F1Z5 is the fabricated GSTIN stored on invoices issued before supplier details were configurable.
  const isSpecimen =
    (invoice.metadata as { sandbox?: boolean } | undefined)?.sandbox === true ||
    !invoice.sellerDetails?.gstin ||
    invoice.sellerDetails.gstin === "29AABCA1234F1Z5";
  drawTextAt(isSpecimen ? "Sandbox specimen - not valid for tax purposes" : "Official SaaS Tax Invoice", M, headerTopY - 27, 8, font, cMuted);

  // RIGHT COLUMN: Cleanly decoupled vertical spacing (NO OVERLAP)
  const rightX = W - M;
  drawRightTextAt(isSpecimen ? "SPECIMEN - NOT A TAX INVOICE" : "TAX INVOICE / RECEIPT", rightX, headerTopY + 2, 14, bold, cDark);
  drawRightTextAt(`Invoice No: ${invoice.invoiceNumber}`, rightX, headerTopY - 14, 10, bold, cNavy);
  drawRightTextAt(`Invoice Date: ${formatDate(invoice.paidAt)}`, rightX, headerTopY - 28, 8.5, font, cMedium);
  drawRightTextAt(`Payment Ref: ${invoice.razorpayPaymentId}`, rightX, headerTopY - 40, 8, font, cMuted);

  // Status Badge (Below Invoice Number / Date)
  const badgeWidth = 58;
  const badgeHeight = 16;
  const badgeX = rightX - badgeWidth;
  const badgeY = headerTopY - 62;

  page.drawRectangle({
    x: badgeX,
    y: badgeY,
    width: badgeWidth,
    height: badgeHeight,
    color: rgb(0.92, 0.98, 0.94),
    borderColor: rgb(0.2, 0.7, 0.35),
    borderWidth: 0.8,
  });
  page.drawText("PAID", {
    x: badgeX + 17,
    y: badgeY + 4,
    size: 8,
    font: bold,
    color: rgb(0.1, 0.55, 0.25),
  });

  // Divider Line
  let currentY = headerTopY - 76;
  page.drawLine({
    start: { x: M, y: currentY },
    end: { x: W - M, y: currentY },
    thickness: 1,
    color: cBorder,
  });

  // -------------------------------------------------------------
  // 3. BILLED BY (SUPPLIER) vs BILLED TO (CUSTOMER)
  // -------------------------------------------------------------
  currentY -= 20;
  const colMid = W / 2 + 15;

  // Column Headers
  drawTextAt("SUPPLIER (BILLED BY)", M, currentY, 8.5, bold, cMedium);
  drawTextAt("CUSTOMER (BILLED TO)", colMid, currentY, 8.5, bold, cMedium);

  currentY -= 14;
  // Entity Names
  const sellerName = invoice.sellerDetails?.name || "Supplier details not configured";
  const customerName = invoice.customerDetails?.name || `Workspace: ${invoice.tenantId}`;
  drawTextAt(sellerName, M, currentY, 9.5, bold, cDark);
  drawTextAt(customerName, colMid, currentY, 9.5, bold, cDark);

  currentY -= 12;
  // Addresses / Workspace ID
  const sellerAddr = invoice.sellerDetails?.address || "Supplier address not configured";
  drawTextAt(sellerAddr, M, currentY, 8.5, font, cMedium);
  drawTextAt(`Workspace ID: ${invoice.tenantId}`, colMid, currentY, 8.5, font, cMedium);

  currentY -= 12;
  // Tax IDs / Email
  const sellerGstin = `GSTIN: ${invoice.sellerDetails?.gstin || "Not configured"}`;
  const customerEmailOrGstin = invoice.customerDetails?.gstin
    ? `Customer GSTIN: ${invoice.customerDetails.gstin}`
    : `Billing Email: ${invoice.customerDetails?.email || invoice.tenantId + "@tenant.aupulens.com"}`;
  drawTextAt(sellerGstin, M, currentY, 8.5, font, cMedium);
  drawTextAt(customerEmailOrGstin, colMid, currentY, 8.5, font, cMedium);

  currentY -= 12;
  // PAN / State
  const sellerPan = `PAN: ${invoice.sellerDetails?.pan || "Not configured"}  |  SAC: 998311`;
  const customerState = `Place of Supply: ${invoice.customerDetails?.state || "Karnataka"}`;
  drawTextAt(sellerPan, M, currentY, 8.5, font, cMedium);
  drawTextAt(customerState, colMid, currentY, 8.5, font, cMedium);

  // -------------------------------------------------------------
  // 4. SUBSCRIPTION PLAN & BILLING PERIOD HIGHLIGHT BANNER
  // -------------------------------------------------------------
  currentY -= 24;
  const bannerHeight = 26;
  const bannerY = currentY - bannerHeight + 6;

  page.drawRectangle({
    x: M,
    y: bannerY,
    width: W - 2 * M,
    height: bannerHeight,
    color: rgb(0.95, 0.97, 1.0),
    borderColor: rgb(0.84, 0.89, 0.98),
    borderWidth: 1,
  });

  const planLabel = `Plan: ${invoice.planName} (${invoice.billingCycle.toUpperCase()})`;
  const periodLabel = `Billing Period: ${formatDate(invoice.billingPeriodStart)} to ${formatDate(invoice.billingPeriodEnd)}`;
  drawTextAt(planLabel, M + 12, bannerY + 8, 8.5, bold, cNavy);
  drawRightTextAt(periodLabel, W - M - 12, bannerY + 8, 8.5, bold, cNavy);

  // -------------------------------------------------------------
  // 5. LINE ITEMS TABLE
  // -------------------------------------------------------------
  currentY = bannerY - 18;
  const tableHeaderHeight = 20;
  const tableHeaderY = currentY - tableHeaderHeight;

  // Table Header Background
  page.drawRectangle({
    x: M,
    y: tableHeaderY,
    width: W - 2 * M,
    height: tableHeaderHeight,
    color: cTableBg,
    borderColor: cBorder,
    borderWidth: 1,
  });

  // Table Column Coordinates
  const colNoX = M + 8;
  const colDescX = M + 32;
  const colSacX = M + 265;
  const colTaxableRightX = W - M - 110;
  const colTotalRightX = W - M - 12;

  drawTextAt("#", colNoX, tableHeaderY + 6, 8, bold, cMedium);
  drawTextAt("Item & Service Description", colDescX, tableHeaderY + 6, 8, bold, cMedium);
  drawTextAt("SAC Code", colSacX, tableHeaderY + 6, 8, bold, cMedium);
  drawRightTextAt("Taxable Value", colTaxableRightX, tableHeaderY + 6, 8, bold, cMedium);
  drawRightTextAt("Total Amount", colTotalRightX, tableHeaderY + 6, 8, bold, cMedium);

  // Table Row 1
  currentY = tableHeaderY - 18;
  drawTextAt("1", colNoX, currentY, 8.5, font, cDark);

  // Safe ASCII title (no unicode dash issues)
  const itemTitle = `Aupulens Cloud SaaS Platform - ${invoice.planName} Tier`;
  drawTextAt(itemTitle, colDescX, currentY, 8.5, bold, cDark);
  drawTextAt(invoice.sellerDetails?.sacCode || "998311", colSacX, currentY, 8.5, font, cDark);
  drawRightTextAt(formatInr(invoice.subtotal), colTaxableRightX, currentY, 8.5, font, cDark);
  drawRightTextAt(formatInr(invoice.amount), colTotalRightX, currentY, 8.5, bold, cDark);

  // Subtitle with period
  currentY -= 13;
  const periodSubtext = `Active cycle: ${formatDate(invoice.billingPeriodStart)} to ${formatDate(invoice.billingPeriodEnd)} (${invoice.billingCycle})`;
  drawTextAt(periodSubtext, colDescX, currentY, 7.5, font, cMuted);

  // Table Bottom Line
  currentY -= 14;
  page.drawLine({
    start: { x: M, y: currentY },
    end: { x: W - M, y: currentY },
    thickness: 1,
    color: cBorder,
  });

  // -------------------------------------------------------------
  // 6. TOTALS & TAX BREAKDOWN (RIGHT) + PAYMENT AUDIT (LEFT)
  // -------------------------------------------------------------
  currentY -= 20;

  // LEFT CARD: Payment Confirmation Box
  const summaryBoxWidth = 210;
  const summaryBoxHeight = 65;
  const summaryBoxY = currentY - summaryBoxHeight + 10;

  page.drawRectangle({
    x: M,
    y: summaryBoxY,
    width: summaryBoxWidth,
    height: summaryBoxHeight,
    color: rgb(0.98, 0.99, 1.0),
    borderColor: cBorder,
    borderWidth: 1,
  });

  drawTextAt("PAYMENT CONFIRMATION", M + 10, summaryBoxY + summaryBoxHeight - 14, 7.5, bold, cNavy);
  drawTextAt("Status: Paid & Verified Server-Side", M + 10, summaryBoxY + summaryBoxHeight - 27, 8, font, cDark);
  drawTextAt(`Gateway: Razorpay (${invoice.razorpayPaymentId})`, M + 10, summaryBoxY + summaryBoxHeight - 39, 7.5, font, cMedium);
  drawTextAt(`Processed on: ${formatDate(invoice.paidAt)}`, M + 10, summaryBoxY + summaryBoxHeight - 51, 7.5, font, cMuted);

  // RIGHT SIDE: Financial Totals
  const totalLabelRightX = W - M - 95;
  const totalValRightX = W - M - 10;
  let taxRowY = currentY;

  drawRightTextAt("Taxable Subtotal:", totalLabelRightX, taxRowY, 8.5, font, cMedium);
  drawRightTextAt(formatInr(invoice.subtotal), totalValRightX, taxRowY, 8.5, font, cDark);
  taxRowY -= 14;

  if (invoice.taxBreakdown?.cgst && invoice.taxBreakdown?.sgst) {
    drawRightTextAt("CGST (9.0%):", totalLabelRightX, taxRowY, 8.5, font, cMedium);
    drawRightTextAt(formatInr(invoice.taxBreakdown.cgst), totalValRightX, taxRowY, 8.5, font, cDark);
    taxRowY -= 13;

    drawRightTextAt("SGST (9.0%):", totalLabelRightX, taxRowY, 8.5, font, cMedium);
    drawRightTextAt(formatInr(invoice.taxBreakdown.sgst), totalValRightX, taxRowY, 8.5, font, cDark);
    taxRowY -= 13;
  } else if (invoice.taxBreakdown?.igst) {
    drawRightTextAt("IGST (18.0%):", totalLabelRightX, taxRowY, 8.5, font, cMedium);
    drawRightTextAt(formatInr(invoice.taxBreakdown.igst), totalValRightX, taxRowY, 8.5, font, cDark);
    taxRowY -= 13;
  } else if (invoice.taxAmount > 0) {
    drawRightTextAt("Tax (18.0%):", totalLabelRightX, taxRowY, 8.5, font, cMedium);
    drawRightTextAt(formatInr(invoice.taxAmount), totalValRightX, taxRowY, 8.5, font, cDark);
    taxRowY -= 13;
  }

  // Horizontal Divider above Total
  taxRowY -= 3;
  page.drawLine({
    start: { x: W - M - 190, y: taxRowY },
    end: { x: W - M, y: taxRowY },
    thickness: 1,
    color: cNavy,
  });
  taxRowY -= 15;

  // Grand Total Highlight
  drawRightTextAt("Total Amount Paid:", totalLabelRightX, taxRowY, 10, bold, cNavy);
  drawRightTextAt(formatInr(invoice.amount), totalValRightX, taxRowY, 11, bold, cNavy);

  // -------------------------------------------------------------
  // 7. FOOTER & COMPLIANCE NOTES
  // -------------------------------------------------------------
  const footerY = M + 35;
  page.drawLine({
    start: { x: M, y: footerY },
    end: { x: W - M, y: footerY },
    thickness: 0.8,
    color: cBorder,
  });

  drawTextAt(
    "Compliance: Computer-generated electronic tax invoice issued under Rule 46 of the CGST Rules, 2017 for SaaS services (SAC 998311).",
    M,
    footerY - 14,
    7.5,
    font,
    cMuted,
  );
  drawTextAt(
    `Support & Inquiries: support@aupulens.com | ${sellerName}`,
    M,
    footerY - 26,
    7.5,
    font,
    cMuted,
  );

  return pdf.save();
}
