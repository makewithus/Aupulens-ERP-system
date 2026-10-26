import mongoose, { Schema, Document, Model } from "mongoose";

export interface IPlatformInvoiceCounter extends Document {
  key: string; // e.g. "invoice_2026"
  seq: number;
}

const PlatformInvoiceCounterSchema = new Schema<IPlatformInvoiceCounter>(
  {
    key: { type: String, required: true, unique: true },
    seq: { type: Number, default: 0 },
  },
  { timestamps: true },
);

export async function getNextInvoiceNumber(year: number = new Date().getFullYear()): Promise<string> {
  const counterModel =
    (mongoose.models.PlatformInvoiceCounter as Model<IPlatformInvoiceCounter>) ||
    mongoose.model<IPlatformInvoiceCounter>(
      "PlatformInvoiceCounter",
      PlatformInvoiceCounterSchema,
    );

  const key = `invoice_${year}`;
  const counter = await counterModel.findOneAndUpdate(
    { key },
    { $inc: { seq: 1 } },
    { upsert: true, new: true },
  );

  const seqStr = String(counter.seq).padStart(5, "0");
  return `AUP-INV-${year}-${seqStr}`;
}

export default (mongoose.models.PlatformInvoiceCounter as Model<IPlatformInvoiceCounter>) ||
  mongoose.model<IPlatformInvoiceCounter>(
    "PlatformInvoiceCounter",
    PlatformInvoiceCounterSchema,
  );
