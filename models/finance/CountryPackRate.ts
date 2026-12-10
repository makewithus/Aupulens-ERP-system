import mongoose, { Schema, Document, Model } from "mongoose";
import { COUNTRY_PACK_IDS, type CountryPackId } from "@/lib/country-packs/contract";

/**
 * LOC-02 (§62.5.1, P9): dated rates and thresholds per pack. Global (not per tenant):
 * a law change is a data release. Dates are IST calendar days (YYYY-MM-DD);
 * `effectiveTo` is the last day the row applies (inclusive).
 */
export interface ICountryPackRate extends Document {
  packId: CountryPackId;
  table: string;
  key: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  tableVersion: number;
  value: Record<string, unknown>;
}

const CountryPackRateSchema = new Schema<ICountryPackRate>(
  {
    packId: { type: String, enum: COUNTRY_PACK_IDS, required: true },
    table: { type: String, required: true },
    key: { type: String, required: true },
    effectiveFrom: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    effectiveTo: { type: String, default: null, match: /^\d{4}-\d{2}-\d{2}$/ },
    tableVersion: { type: Number, required: true, min: 1 },
    value: { type: Schema.Types.Mixed, required: true },
  },
  { timestamps: true, collection: "country_pack_rates" },
);

CountryPackRateSchema.index({ packId: 1, table: 1, key: 1, effectiveFrom: 1 }, { unique: true });

const CountryPackRate: Model<ICountryPackRate> =
  (mongoose.models.CountryPackRate as Model<ICountryPackRate>) ||
  mongoose.model<ICountryPackRate>("CountryPackRate", CountryPackRateSchema);

export default CountryPackRate;
