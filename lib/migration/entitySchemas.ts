/**
 * Canonical target-field definitions per importable entity.
 *
 * This is the single source of truth the whole migration pipeline reads:
 *  - the mapper suggests sourceColumn -> field.key using `aliases`
 *  - the validator enforces `required` and `validate`
 *  - the importer's transform (importer.ts) reads mapped values by field.key
 *
 * Keep field.key stable — it's the contract between mapping, validation and the
 * importer's transform functions.
 */

import { MIGRATION_ENTITY, type MigrationEntity } from "@/lib/migration/constants";

export type FieldValidator =
  | "email"
  | "phone"
  | "gstin"
  | "number"
  | "money"
  | "date"
  | "nonEmpty";

export interface TargetField {
  key: string;
  label: string;
  required: boolean;
  /** Lowercased header fragments that hint this field during auto-mapping. */
  aliases: string[];
  /** Optional format check applied by the validation engine. */
  validate?: FieldValidator;
  help?: string;
}

export interface EntitySchema {
  entity: MigrationEntity;
  label: string;
  fields: TargetField[];
  /**
   * Field keys used to detect duplicates (within the file and against existing
   * records). A row matches an existing record if ALL non-empty keys match.
   */
  dedupeKeys: string[];
}

const CUSTOMER_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.CUSTOMER,
  label: "Customers",
  dedupeKeys: ["gstin", "email", "name"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["customer_id", "customerid", "customer id", "sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id", "legacycustomerid", "legacy customer id", "customercode", "customer code", "code"] },
    { key: "name", label: "Name / Company", required: true, aliases: ["customer_name", "customername", "customer name", "name", "customer", "party", "companyname", "company", "ledgername", "account name"], validate: "nonEmpty" },
    { key: "displayName", label: "Display Name", required: false, aliases: ["displayname", "display name", "shortname", "alias"] },
    { key: "email", label: "Email", required: false, aliases: ["email", "e-mail", "emailid", "mail"], validate: "email" },
    { key: "phone", label: "Phone", required: false, aliases: ["phone", "telephone", "landline", "contact"], validate: "phone" },
    { key: "mobile", label: "Mobile", required: false, aliases: ["mobile", "cell", "mobileno", "whatsapp"], validate: "phone" },
    { key: "gstin", label: "GSTIN", required: false, aliases: ["gstin", "gst", "gstno", "gst number", "gstnumber", "taxid"], validate: "gstin" },
    { key: "pan", label: "PAN", required: false, aliases: ["pan", "panno", "pan number"] },
    { key: "street", label: "Address Line 1", required: false, aliases: ["street", "address", "address1", "addressline1", "add1"] },
    { key: "street2", label: "Address Line 2", required: false, aliases: ["street2", "address2", "addressline2", "add2"] },
    { key: "city", label: "City", required: false, aliases: ["city", "town", "district"] },
    { key: "stateName", label: "State", required: false, aliases: ["state", "statename", "region", "province"] },
    { key: "country", label: "Country", required: false, aliases: ["country", "countryname", "country name"] },
    { key: "currency", label: "Currency", required: false, aliases: ["currency", "currencycode", "currency code"] },
    { key: "paymentTerms", label: "Payment Terms", required: false, aliases: ["payment_terms", "paymentterms", "payment terms", "terms"] },
    { key: "entityType", label: "Entity Type", required: false, aliases: ["entity_type", "entitytype", "entity type", "legaltype", "legal type"] },
    { key: "zip", label: "Pincode / ZIP", required: false, aliases: ["zip", "pincode", "pin", "postal", "postcode"] },
    { key: "openingBalance", label: "Opening Balance", required: false, aliases: ["openingbalance", "opening balance", "balance", "outstanding"], validate: "money" },
    { key: "status", label: "Status", required: false, aliases: ["status", "customerstatus", "customer status", "active", "is_active", "is active", "active flag"] },
  ],
};

const VENDOR_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.VENDOR,
  label: "Vendors",
  dedupeKeys: ["gstin", "contactEmail", "name"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["vendor_id", "vendorid", "vendor id", "sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id", "legacyvendorid", "legacy vendor id", "vendorcode", "vendor code", "code"] },
    { key: "name", label: "Vendor Name", required: true, aliases: ["vendor_name", "vendorname", "vendor name", "name", "vendor", "supplier", "party", "companyname", "ledgername"], validate: "nonEmpty" },
    { key: "category", label: "Category", required: false, aliases: ["category", "type", "group", "vendortype"] },
    { key: "contactEmail", label: "Email", required: false, aliases: ["email", "e-mail", "emailid", "mail"], validate: "email" },
    { key: "phone", label: "Phone", required: false, aliases: ["phone", "mobile", "contact", "telephone"], validate: "phone" },
    { key: "gstin", label: "GSTIN", required: false, aliases: ["gstin", "gst", "gstno", "gst number", "taxid"], validate: "gstin" },
    { key: "address", label: "Address", required: false, aliases: ["address", "street", "location"] },
    { key: "stateName", label: "State", required: false, aliases: ["state", "statename", "region", "province"] },
    { key: "country", label: "Country", required: false, aliases: ["country", "countryname", "country name"] },
    { key: "paymentTerms", label: "Payment Terms", required: false, aliases: ["payment_terms", "paymentterms", "payment terms", "terms"] },
    { key: "status", label: "Active Status", required: false, aliases: ["is_active", "is active", "active", "status"] },
  ],
};

const PRODUCT_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.PRODUCT,
  label: "Products",
  dedupeKeys: ["sku"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id", "legacyproductid", "legacy product id", "productcode", "product code", "productid", "product id"] },
    { key: "name", label: "Product Name", required: true, aliases: ["name", "product", "productname", "product name", "item", "itemname"], validate: "nonEmpty" },
    { key: "sku", label: "SKU / Code", required: false, aliases: ["sku", "code", "itemcode", "item code", "default_code", "partno", "productcode", "product code", "productid", "product id"] },
    { key: "category", label: "Category", required: false, aliases: ["category", "productcategory", "product category", "categ", "group"] },
    { key: "subcategory", label: "Subcategory", required: false, aliases: ["subcategory", "sub category", "subcat"] },
    { key: "brand", label: "Brand", required: false, aliases: ["brand", "manufacturer", "make"] },
    { key: "type", label: "Type (consu/service/combo)", required: false, aliases: ["type", "item_type", "itemtype", "item type", "producttype", "product type", "kind"] },
    { key: "salesPrice", label: "Sales Price", required: false, aliases: ["salesprice", "sales price", "unitprice", "unit price", "listprice", "list price inr", "list_price_inr", "price", "rate", "mrp", "sellingprice", "selling price"], validate: "money" },
    { key: "cost", label: "Cost Price", required: false, aliases: ["cost", "costprice", "purchaseprice", "standardprice", "buyprice"], validate: "money" },
    { key: "stockQuantity", label: "Stock Quantity", required: false, aliases: ["stockquantity", "stock quantity", "opening_stock_qty", "opening stock qty", "openingstockqty", "availablequantity", "available quantity", "qty", "quantity", "onhand", "on hand"], validate: "number" },
    { key: "preferredVendor", label: "Preferred Vendor", required: false, aliases: ["preferred_vendor", "preferredvendor", "preferred vendor", "vendor_id", "vendorid"] },
    { key: "currency", label: "Currency", required: false, aliases: ["currency", "currencycode", "currency code"] },
    { key: "status", label: "Status", required: false, aliases: ["status", "productstatus", "product status", "state", "is_active", "is active", "active flag"] },
    // NOTE: HSN/SAC is intentionally omitted — the Product model has no HSN field
    // yet (invoices carry HSN as free text). Add it here once Product gains one.
    { key: "description", label: "Description", required: false, aliases: ["description", "desc", "details", "notes"] },
  ],
};

const SALES_ORDER_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.SALES_ORDER,
  label: "Sales Orders",
  dedupeKeys: ["number"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["sourceid", "source id", "salesorderid", "sales order id", "orderid", "order id"] },
    { key: "number", label: "Sales Order Number", required: true, aliases: ["salesorderno", "sales order no", "salesordernumber", "sales order number", "order_id", "orderid", "orderno", "order no", "orderref", "order ref"], validate: "nonEmpty" },
    { key: "customerName", label: "Customer Name / Code", required: true, aliases: ["customer", "customername", "customer name", "customercode", "customer code", "client", "buyer"], validate: "nonEmpty" },
    { key: "orderDate", label: "Order Date", required: true, aliases: ["date", "orderdate", "order date", "salesorderdate", "sales order date"], validate: "date" },
    { key: "totalAmount", label: "Order Total", required: false, aliases: ["total", "amount", "ordertotal", "order total", "grandtotal"], validate: "money" },
    { key: "status", label: "Status", required: false, aliases: ["status", "orderstatus", "order status", "state"] },
  ],
};

const SALES_ORDER_LINE_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.SALES_ORDER_LINE,
  label: "Sales Order Lines",
  dedupeKeys: ["orderSourceId", "productName", "qty", "unitPrice"],
  fields: [
    { key: "orderSourceId", label: "Sales Order Number / ID", required: true, aliases: ["salesorderno", "sales order no", "salesordernumber", "sales order number", "orderno", "order no", "orderref", "order ref"] },
    { key: "productSourceId", label: "Product Code / ID", required: false, aliases: ["productcode", "product code", "itemcode", "item code", "sku", "product_id"] },
    { key: "productName", label: "Product Name", required: false, aliases: ["itemname", "item name", "product", "productname", "product name", "description"] },
    { key: "qty", label: "Quantity", required: true, aliases: ["quantity", "qty"], validate: "number" },
    { key: "unitPrice", label: "Unit Price", required: true, aliases: ["rate", "price", "unitprice", "unit price"], validate: "money" },
    { key: "lineTotal", label: "Line Total", required: false, aliases: ["amount", "total", "linetotal", "line total"], validate: "money" },
    { key: "discount", label: "Discount", required: false, aliases: ["discount", "disc"], validate: "number" },
    { key: "taxRate", label: "Tax Rate %", required: false, aliases: ["taxrate", "tax rate", "gst", "tax"], validate: "number" },
    { key: "hsn", label: "HSN / SAC", required: false, aliases: ["hsn", "sac", "hsncode"] },
  ],
};

const SALES_INVOICE_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.SALES_INVOICE,
  label: "Sales Invoices",
  dedupeKeys: ["number"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id", "legacyinvoiceid", "legacy invoice id"] },
    { key: "number", label: "Invoice Number", required: true, aliases: ["invoice_id", "invoiceid", "invoice id", "invoicenumber", "invoice number", "invno", "invoiceno", "invoice no", "docnum", "voucherno", "external_reference", "external reference", "legacyinvoiceid", "legacy invoice id"], validate: "nonEmpty" },
    { key: "customerName", label: "Customer Name", required: true, aliases: ["customer_id", "customerid", "customer id", "customer", "customername", "customer name", "party", "buyer", "client", "customerlegacyid", "customer legacy id"], validate: "nonEmpty" },
    { key: "invoiceDate", label: "Invoice Date", required: true, aliases: ["date", "invoicedate", "docdate"], validate: "date" },
    { key: "dueDate", label: "Due Date", required: false, aliases: ["due_date", "due date", "duedate"], validate: "date" },
    { key: "currency", label: "Currency", required: false, aliases: ["currency", "currency code"] },
    { key: "subtotalAmount", label: "Subtotal", required: false, aliases: ["subtotal_inr", "subtotal inr", "subtotal", "taxable amount"], validate: "money" },
    { key: "taxAmount", label: "Tax Amount", required: false, aliases: ["tax_inr", "tax inr", "tax amount"], validate: "money" },
    { key: "totalAmount", label: "Total Amount", required: false, aliases: ["total_inr", "total inr", "total", "amount", "netamount", "grandtotal"], validate: "money" },
    { key: "status", label: "Status", required: false, aliases: ["status", "invoice status"] },
    { key: "reference", label: "External Reference", required: false, aliases: ["external_reference", "external reference", "reference"] },
  ],
};

const INVOICE_ITEM_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.INVOICE_ITEM,
  label: "Invoice Line Items",
  dedupeKeys: ["invoiceSourceId", "productName", "qty", "unitPrice"],
  fields: [
    { key: "invoiceSourceId", label: "Invoice Number / ID", required: true, aliases: ["invoicenumber", "invno", "invoiceno", "invoice no", "docnum", "voucherno", "invoice_id", "invoicelegacyid", "invoice legacy id"] },
    { key: "productSourceId", label: "Product Code / ID", required: false, aliases: ["productcode", "itemcode", "sku", "product_id", "productlegacyid", "product legacy id"] },
    { key: "productName", label: "Product Name", required: false, aliases: ["itemname", "product", "item", "description", "particulars"] },
    { key: "qty", label: "Quantity", required: true, aliases: ["quantity", "qty"], validate: "number" },
    { key: "unitPrice", label: "Unit Price", required: true, aliases: ["rate", "price", "unitprice"], validate: "money" },
    { key: "lineTotal", label: "Line Total", required: false, aliases: ["amount", "total", "linetotal"], validate: "money" },
    { key: "discount", label: "Discount", required: false, aliases: ["discount", "disc"] },
    { key: "taxRate", label: "Tax Rate %", required: false, aliases: ["taxrate", "gst", "tax"] },
    { key: "hsn", label: "HSN / SAC", required: false, aliases: ["hsn", "sac", "hsncode"] },
  ],
};

const PURCHASE_INVOICE_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.PURCHASE_INVOICE,
  label: "Purchase Invoices",
  dedupeKeys: ["number", "vendorName"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id", "legacybillid", "legacy bill id", "legacypurchaseinvoiceid", "legacy purchase invoice id"] },
    { key: "number", label: "Bill / Invoice Number", required: true, aliases: ["bill_id", "billid", "bill id", "billno", "invoice_id", "invoiceid", "invoice id", "invoicenumber", "invoice number", "invno", "invoiceno", "invoice no", "docnum", "voucherno"], validate: "nonEmpty" },
    { key: "vendorName", label: "Vendor Name", required: true, aliases: ["vendor_id", "vendorid", "vendor id", "vendor", "supplier", "party", "creditor"], validate: "nonEmpty" },
    { key: "invoiceDate", label: "Bill Date", required: true, aliases: ["bill_date", "billdate", "bill date", "date", "docdate"], validate: "date" },
    { key: "totalAmount", label: "Total Amount", required: true, aliases: ["total_inr", "totalinr", "total inr", "total", "amount", "netamount", "grandtotal"], validate: "money" },
  ],
};

const PAYMENT_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.PAYMENT,
  label: "Payments / Receipts",
  dedupeKeys: ["reference"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["receipt_id", "receiptid", "receipt id", "sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id", "legacypaymentid", "legacy payment id", "paymentref", "payment ref"] },
    { key: "type", label: "Type (Payment/Receipt)", required: false, aliases: ["payment_method", "paymentmethod", "payment method", "type", "vouchertype", "paymentdirection", "payment direction", "paymentmode", "payment mode", "mode", "receipt"] },
    { key: "partyName", label: "Party Name", required: false, aliases: ["customer_id", "customerid", "customer id", "party", "customer", "vendor", "account", "customercode", "customer code", "customerlegacyid", "customer legacy id", "vendorlegacyid", "vendor legacy id"] },
    { key: "invoiceSourceId", label: "Invoice Number / ID", required: false, aliases: ["invoicenumber", "invoice number", "invoiceno", "invoice no", "invoice_id", "invoicelegacyid", "invoice legacy id"] },
    { key: "amount", label: "Amount", required: true, aliases: ["amount_inr", "amountinr", "amount inr", "amount", "value", "total"], validate: "money" },
    { key: "date", label: "Date", required: true, aliases: ["receipt_date", "receiptdate", "receipt date", "date", "paymentdate"], validate: "date" },
    { key: "reference", label: "Reference / Cheque No", required: false, aliases: ["ref", "reference", "referenceno", "reference no", "cheque", "utr", "legacypaymentid", "legacy payment id"] },
  ],
};

const EXPENSE_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.EXPENSE,
  label: "Expenses",
  dedupeKeys: ["date", "amount", "expenseAccount"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id"] },
    { key: "date", label: "Date", required: true, aliases: ["date", "expensedate"], validate: "date" },
    { key: "expenseAccount", label: "Expense Account", required: true, aliases: ["account", "category", "head", "expensehead"] },
    { key: "amount", label: "Amount", required: true, aliases: ["amount", "value"], validate: "money" },
    { key: "reference", label: "Reference", required: false, aliases: ["ref", "billno", "reference"] },
    { key: "paidThrough", label: "Paid Through (Bank/Cash)", required: false, aliases: ["paidfrom", "bank", "cash"] },
  ],
};

const ACCOUNT_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.ACCOUNT,
  label: "Chart of Accounts / Ledgers",
  dedupeKeys: ["accountName"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id", "legacyaccountid", "legacy account id"] },
    { key: "accountName", label: "Account Name", required: true, aliases: ["name", "ledgername", "accountname"], validate: "nonEmpty" },
    { key: "accountCode", label: "Account Code", required: false, aliases: ["code", "accountcode", "ledgercode"] },
    { key: "accountType", label: "Account Type / Group", required: false, aliases: ["account_type", "accounttype", "type", "group", "under", "category"] },
    { key: "normalBalance", label: "Normal Balance", required: false, aliases: ["normal_balance", "normal balance", "balance nature"] },
    { key: "openingBalance", label: "Opening Balance", required: false, aliases: ["openingbalance", "balance", "opbal"], validate: "money" },
  ],
};

const JOURNAL_ENTRY_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.JOURNAL_ENTRY,
  label: "Journal Entries",
  dedupeKeys: ["journalId"],
  fields: [
    { key: "journalId", label: "Journal ID", required: true, aliases: ["journal_id", "journal id", "journal number", "voucher no", "voucher number"], validate: "nonEmpty" },
    { key: "journalDate", label: "Journal Date", required: true, aliases: ["journal_date", "journal date", "date", "posting date"], validate: "date" },
    { key: "sourceType", label: "Source Type", required: false, aliases: ["source_type", "source type", "transaction type"] },
    { key: "sourceReference", label: "Source Reference", required: false, aliases: ["source_id", "source id", "reference"] },
    { key: "status", label: "Status", required: true, aliases: ["status", "journal_status", "journal status"], validate: "nonEmpty" },
    { key: "currency", label: "Currency", required: false, aliases: ["currency", "currency code"] },
    { key: "linesJson", label: "Journal Lines (JSON)", required: true, aliases: ["lines_json"], validate: "nonEmpty", help: "Generated from the Journal Lines worksheet. Do not edit unless repairing a source row." },
  ],
};

const EMPLOYEE_SCHEMA: EntitySchema = {
  entity: MIGRATION_ENTITY.EMPLOYEE,
  label: "Employees",
  dedupeKeys: ["email", "employeeId"],
  fields: [
    { key: "sourceId", label: "Source / External ID", required: false, aliases: ["sourceid", "source id", "guid", "externalid", "external id", "legacyid", "legacy id"] },
    { key: "firstName", label: "First Name", required: true, aliases: ["firstname", "first name", "fname", "name", "fullname", "full name", "employee name"], validate: "nonEmpty" },
    { key: "lastName", label: "Last Name", required: false, aliases: ["lastname", "lname"] },
    { key: "email", label: "Email", required: false, aliases: ["email", "emailid", "workemail", "work email"], validate: "email" },
    { key: "employeeId", label: "Employee ID", required: false, aliases: ["empid", "employeeid", "employee id", "employee code", "employeecode", "id"] },
    { key: "phone", label: "Phone", required: false, aliases: ["phone", "mobile", "mobile number", "contact"], validate: "phone" },
    { key: "department", label: "Department", required: false, aliases: ["department", "dept"] },
    { key: "designation", label: "Designation", required: false, aliases: ["designation", "title", "jobtitle", "job title"] },
    { key: "joiningDate", label: "Joining Date", required: false, aliases: ["joiningdate", "joining date", "datejoined", "date joined", "dateofjoining", "date of joining", "doj"], validate: "date" },
    { key: "status", label: "Status", required: false, aliases: ["status", "employment status", "employeestatus", "employee status", "state"] },
  ],
};

const SCHEMAS: Partial<Record<MigrationEntity, EntitySchema>> = {
  [MIGRATION_ENTITY.CUSTOMER]: CUSTOMER_SCHEMA,
  [MIGRATION_ENTITY.VENDOR]: VENDOR_SCHEMA,
  [MIGRATION_ENTITY.PRODUCT]: PRODUCT_SCHEMA,
  [MIGRATION_ENTITY.SALES_ORDER]: SALES_ORDER_SCHEMA,
  [MIGRATION_ENTITY.SALES_ORDER_LINE]: SALES_ORDER_LINE_SCHEMA,
  [MIGRATION_ENTITY.SALES_INVOICE]: SALES_INVOICE_SCHEMA,
  [MIGRATION_ENTITY.INVOICE_ITEM]: INVOICE_ITEM_SCHEMA,
  [MIGRATION_ENTITY.PURCHASE_INVOICE]: PURCHASE_INVOICE_SCHEMA,
  [MIGRATION_ENTITY.PAYMENT]: PAYMENT_SCHEMA,
  [MIGRATION_ENTITY.EXPENSE]: EXPENSE_SCHEMA,
  [MIGRATION_ENTITY.ACCOUNT]: ACCOUNT_SCHEMA,
  [MIGRATION_ENTITY.JOURNAL_ENTRY]: JOURNAL_ENTRY_SCHEMA,
  [MIGRATION_ENTITY.EMPLOYEE]: EMPLOYEE_SCHEMA,
};

export function getEntitySchema(entity: string): EntitySchema | null {
  return (SCHEMAS as Record<string, EntitySchema>)[entity] ?? null;
}

export function listEntitySchemas(): EntitySchema[] {
  return Object.values(SCHEMAS);
}
