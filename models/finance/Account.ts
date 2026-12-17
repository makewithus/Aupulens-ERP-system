import mongoose, { Schema, Document } from "mongoose";
import { ACCOUNT_CLASS_IDS, isAccountClassId, resolvePlLayer, type AccountClassId, type PlLayer } from "@/lib/accounting/classes/registry";
import { inferAccountClass } from "@/lib/accounting/classes/inferFromLegacy";
import { classDerivedFields, legacyFallbackFields } from "@/lib/accounting/classes/accountFields";
import { deriveTaxonomy, taxonomyGaps } from "@/lib/accounting/classes/classificationRules";
import AccountType from "./AccountType";

export interface IAccount extends Document {
  tenantId?: string;
  // --- Account class (PRD §66 ACC-02, §67.2): the one meaning-bearing choice; the rest is derived ---
  accountClass?: AccountClassId; // required on new accounts; existing ones are classified by ACC-07
  classSource?: "explicit" | "inferred_type" | "inferred_name";
  nature?: string;
  element?: string | null;
  /** §62.3.1 taxonomy (`nature` is the traditional class): derived from the class by classificationRules, never from a request. */
  subtype?: string;
  plLayer?: PlLayer;
  statementLines?: Record<string, string>;
  normalBalance?: string;
  controlRole?: string;
  partyType?: string | null;
  manualPosting?: string;
  isPosting?: boolean;
  classProfileVersion?: number;
  currency?: string;
  overdraftLimitMinor?: number; // bank only, integer paise (§66.2, §37A)
  firstPostedAt?: Date; // set by the posting service on the first line; locks the class (ACC-03)
  // --- Old fields (made optional to not break old code/data) ---
  code?: string;
  name?: string;
  account_type?: string;
  type?: string;
  reconcile?: boolean;
  tax_ids?: number[];
  internal_group?: string;
  normal_balance?: "debit" | "credit";
  is_contra_account?: boolean;
  company_id?: number;
  currency_id?: number;
  parentId?: mongoose.Types.ObjectId;
  parentCode?: string;
  
  // --- New fields for Chart of Accounts feature ---
  accountName?: string;
  accountCode?: string;
  accountType?: mongoose.Types.ObjectId;
  parentAccountId?: mongoose.Types.ObjectId;
  description?: string;
  documents?: string[];
  isLocked?: boolean;
  isActive?: boolean;
  status?: string;
  watchlist?: boolean;
  // True only for the boilerplate rows auto-created by seedChartOfAccounts()
  // (e.g. the generic "Bank Current Account" placeholder) so bank/cash
  // pickers (Payments "Deposit To", Journal Entries) can exclude them until
  // the tenant explicitly adds a real bank account of their own.
  isSystemSeeded?: boolean;
  /** §67.2: seeded control or system account (name editable, class locked). Not isSystemSeeded or isLocked. */
  isSystem?: boolean;
  /** §67.2: where the account came from (seed, user, agent, migration...). */
  provenance?: { source: string; confidence?: number; reason?: string };
  /** §67.17 FIN-E08: optional per-account required or blocked ledger dimensions. */
  dimensionPolicy?: { required?: string[]; blocked?: string[] };

  createdBy?: mongoose.Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const AccountSchema: Schema<IAccount> = new Schema(
  {
    tenantId: { type: String, index: true },
    // Account class and the fields derived from it (written by the pre-validate hook below, never from a request)
    accountClass: { type: String, enum: ACCOUNT_CLASS_IDS },
    classSource: { type: String, enum: ["explicit", "inferred_type", "inferred_name"] },
    nature: { type: String },
    element: { type: String },
    subtype: { type: String },
    plLayer: { type: String },
    statementLines: { type: Schema.Types.Mixed },
    normalBalance: { type: String },
    controlRole: { type: String },
    partyType: { type: String },
    manualPosting: { type: String },
    isPosting: { type: Boolean },
    classProfileVersion: { type: Number },
    currency: { type: String, default: "INR" },
    overdraftLimitMinor: {
      type: Number,
      validate: { validator: (v: number) => v == null || (Number.isSafeInteger(v) && v >= 0), message: "overdraftLimitMinor must be a non-negative integer (paise)" },
    },
    firstPostedAt: { type: Date },
    // Old fields
    code: { type: String, trim: true },
    name: { type: String, trim: true },
    account_type: {
      type: String,
      enum: [
        "asset_receivable",
        "asset_cash",
        "asset_current",
        "asset_non_current",
        "asset_prepayments",
        "asset_fixed",
        "liability_payable",
        "liability_credit_card",
        "liability_current",
        "liability_non_current",
        "equity",
        "equity_unaffected",
        "income",
        "income_other",
        "expense",
        "expense_depreciation",
        "expense_direct_cost",
        "off_balance",
      ],
    },
    reconcile: { type: Boolean, default: false },
    // Raw legacy `type` string written by older imports/seeds; wrapped in { type: String } for Mongoose.
    type: { type: String, trim: true },
    tax_ids: [{ type: Number }],
    internal_group: {
      type: String,
      enum: [
        "asset",
        "liability",
        "equity",
        "income",
        "expense",
        "off_balance",
      ],
    },
    // Optional normal-side override for contra accounts. Legacy accounts fall
    // back to the normal balance implied by internal_group in report helpers.
    normal_balance: { type: String, enum: ["debit", "credit"] },
    is_contra_account: { type: Boolean },
    company_id: { type: Number },
    currency_id: { type: Number },
    parentId: { type: Schema.Types.ObjectId, ref: "Account", default: null },
    parentCode: { type: String, default: null },
    
    // New fields
    accountName: { type: String, trim: true },
    accountCode: { type: String, trim: true },
    accountType: { type: Schema.Types.ObjectId, ref: "AccountType" },
    parentAccountId: { type: Schema.Types.ObjectId, ref: "Account" },
    description: { type: String, maxlength: 500 },
    documents: [{ type: String }],
    isLocked: { type: Boolean, default: false },
    isActive: { type: Boolean, default: true },
    status: { type: String, default: "active" },
    watchlist: { type: Boolean, default: false },
    isSystemSeeded: { type: Boolean, default: false },
    isSystem: { type: Boolean },
    provenance: {
      type: new Schema({ source: { type: String, required: true }, confidence: Number, reason: String }, { _id: false }),
      default: undefined,
    },
    dimensionPolicy: {
      type: new Schema({ required: { type: [String], default: [] }, blocked: { type: [String], default: [] } }, { _id: false }),
      default: undefined,
    },

    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

export const ACCOUNT_CLASS_REQUIRED = "ACCOUNT_CLASS_REQUIRED";

// ACC-02: every new account gets a class. An explicit class wins; otherwise it is inferred from the
// legacy type the caller already sends (account_type, or the AccountType picked in the new screen),
// so existing create paths keep working. No class and no usable type → ACCOUNT_CLASS_REQUIRED.
// Existing accounts without a class still save; ACC-07 classifies them.
AccountSchema.pre("validate", async function () {
  if (this.accountClass && !isAccountClassId(this.accountClass)) return; // enum validator reports it
  if (!this.accountClass && this.isNew) {
    let typeName: string | undefined;
    let typeSegment: string | undefined;
    if (!this.account_type && this.accountType) {
      const t = await AccountType.findOne({ _id: this.accountType, tenantId: this.tenantId })
        .select("name segment")
        .lean<{ name?: string; segment?: string }>();
      typeName = t?.name;
      typeSegment = t?.segment;
    }
    const inferred = inferAccountClass({
      account_type: this.account_type,
      type: this.type,
      typeName,
      typeSegment,
      name: this.accountName || this.name,
    });
    if (!inferred) {
      this.invalidate("accountClass", ACCOUNT_CLASS_REQUIRED);
      return;
    }
    this.accountClass = inferred.accountClass;
    this.classSource = inferred.source === "name" ? "inferred_name" : "inferred_type";
  } else if (this.accountClass && this.isModified("accountClass") && !this.isModified("classSource")) {
    this.classSource = "explicit";
  }
  if (!this.accountClass) return;

  Object.assign(this, classDerivedFields(this.accountClass));
  if (this.accountClass !== "group") {
    // §62.3.3 / COA-AD-V02: no account saves without element, subtype and statement lines. A pack row's
    // finer subtype (ROU, OCI) is kept; a class change resets it to the class default.
    const tax = deriveTaxonomy(this.accountClass, !this.isNew && this.isModified("accountClass") ? null : this.subtype);
    const gaps = taxonomyGaps(tax);
    if (gaps.length) {
      this.invalidate("accountClass", `COA_AD_V02: the ${this.accountClass} class gives no ${gaps.join(", ")}.`);
      return;
    }
    this.subtype = tax.subtype!;
    this.plLayer = resolvePlLayer(this.accountClass, this.subtype);
    this.statementLines = tax.statementLines as Record<string, string>;
  }
  const legacy = legacyFallbackFields(this.accountClass);
  if (!this.isNew && this.isModified("accountClass")) {
    // ACC-03: a class change (allowed only before postings) moves the legacy statement group with it
    this.set("internal_group", legacy.internal_group);
    this.set("is_contra_account", legacy.is_contra_account === true);
    this.set("normal_balance", legacy.normal_balance);
    return;
  }
  for (const [key, value] of Object.entries(legacy)) {
    if (value !== undefined && this.get(key) == null) this.set(key, value);
  }
});

// Indexing for performance and uniqueness
// Old unique index - make it partial so it doesn't fail on new docs without code
AccountSchema.index(
  { tenantId: 1, code: 1 }, 
  { unique: true, partialFilterExpression: { code: { $exists: true, $type: "string" } } }
);
AccountSchema.index({ code: 1 });

// New unique indexes for the new feature
AccountSchema.index(
  { tenantId: 1, accountName: 1 }, 
  { unique: true, partialFilterExpression: { accountName: { $exists: true, $type: "string" } } }
);
AccountSchema.index(
  { tenantId: 1, accountCode: 1 }, 
  { unique: true, partialFilterExpression: { accountCode: { $exists: true, $type: "string" } } }
);

const Account =
  (mongoose.models?.Account as mongoose.Model<IAccount>) ||
  mongoose.model<IAccount>("Account", AccountSchema);

export default Account;
