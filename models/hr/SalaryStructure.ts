import mongoose, { Schema, Document, Model } from "mongoose";

export interface ISalaryComponent {
  code: string;
  name?: string;
  kind: "earning" | "deduction" | "employer_contribution";
  formula: string;
  inWages: boolean;
  taxable: boolean;
  prorate: boolean;
  accountRole: string;
}

export interface ISalaryStructure extends Document {
  tenantId: string;
  name: string;
  version: number;
  active: boolean;
  components: ISalaryComponent[];
  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const SalaryComponentSchema = new Schema(
  {
    code: { type: String, required: true, trim: true, uppercase: true },
    name: { type: String, trim: true },
    kind: {
      type: String,
      enum: ["earning", "deduction", "employer_contribution"],
      required: true,
    },
    formula: { type: String, required: true, trim: true },
    inWages: { type: Boolean, default: true },
    taxable: { type: Boolean, default: true },
    prorate: { type: Boolean, default: true },
    accountRole: { type: String, required: true, default: "salary_expense" },
  },
  { _id: false },
);

const SalaryStructureSchema = new Schema<ISalaryStructure>(
  {
    tenantId: { type: String, required: true, index: true },
    name: { type: String, required: true, trim: true },
    version: { type: Number, required: true, min: 1, default: 1 },
    active: { type: Boolean, default: true },
    components: { type: [SalaryComponentSchema], default: [] },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

SalaryStructureSchema.index(
  { tenantId: 1, name: 1, version: 1 },
  { unique: true },
);

const SalaryStructure: Model<ISalaryStructure> =
  (mongoose.models.SalaryStructure as Model<ISalaryStructure>) ||
  mongoose.model<ISalaryStructure>("SalaryStructure", SalaryStructureSchema);

export default SalaryStructure;

