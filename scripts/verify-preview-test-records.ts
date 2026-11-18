import "dotenv/config";
import mongoose from "mongoose";
import dns from "node:dns";

// Fix for Windows environments where Node c-ares defaults to 127.0.0.1 without a local DNS daemon,
// which causes mongodb+srv:// SRV queries to fail with querySrv ECONNREFUSED.
try {
  const publicDns = ["8.8.8.8", "1.1.1.1"];
  dns.setServers(publicDns);
  if ((dns as any).promises?.setServers) {
    (dns as any).promises.setServers(publicDns);
  }
} catch {
  // Ignore in environments where setServers is restricted
}

async function main() {
  const uri = process.env.ATLAS_READONLY_URI || process.env.MONGODB_URI;
  if (!uri) {
    console.error("No database URI available. Please set ATLAS_READONLY_URI or MONGODB_URI.");
    process.exit(1);
  }

  // Safety check: ensure connection
  await mongoose.connect(uri);
  const db = mongoose.connection.db!;
  const tenantId = "default-tenant";

  console.log(`\n======================================================`);
  console.log(`PREVIEW DATABASE READ-ONLY VERIFICATION (${tenantId})`);
  console.log(`Target Database Name: ${db.databaseName}`);
  console.log(`Target Host: ${mongoose.connection.host}`);
  console.log(`======================================================\n`);

  // 1. Customers created with prefix PREVIEW_AI_TEST_
  const customers = await db.collection("customers").find({
    tenantId,
    "header.name": { $regex: /^PREVIEW_AI_TEST_/ },
  }).toArray();

  console.log(`[1] CUSTOMERS (found ${customers.length}):`);
  const nameCounts: Record<string, number> = {};
  for (const c of customers) {
    const name = c.header?.name || "unnamed";
    nameCounts[name] = (nameCounts[name] || 0) + 1;
    console.log(`  - ID: ${c._id}`);
    console.log(`    Name: ${c.header?.name}`);
    console.log(`    Email: ${c.contact_details?.email}`);
    console.log(`    Phone: ${c.contact_details?.phone}`);
    console.log(`    Tenant: ${c.tenantId}`);
  }

  // Duplicate Check
  console.log(`\n[1b] DUPLICATE RECORD AUDIT:`);
  let hasDuplicates = false;
  for (const [name, count] of Object.entries(nameCounts)) {
    if (count > 1) {
      console.warn(`  WARNING: Duplicate customer found: "${name}" appeared ${count} times.`);
      hasDuplicates = true;
    }
  }
  if (!hasDuplicates) {
    console.log(`  ✓ No duplicate PREVIEW_AI_TEST_ customers detected.`);
  }

  const custIds = customers.map(c => c._id);
  const custIdStrings = customers.map(c => String(c._id));

  // 2. Quotations
  const quotes = await db.collection("salesquotations").find({
    tenantId,
    $or: [
      { customerId: { $in: [...custIds, ...custIdStrings] } },
      { "lineItems.description": { $regex: /PREVIEW_AI_TEST_/ } },
      { "lineItems.name": { $regex: /PREVIEW_AI_TEST_/ } },
    ],
  }).toArray();

  console.log(`\n[2] SALES QUOTATIONS (found ${quotes.length}):`);
  for (const q of quotes) {
    console.log(`  - ID: ${q._id}`);
    console.log(`    Name/Number: ${q.name || q.quoteNumber}`);
    console.log(`    CustomerId: ${q.customerId}`);
    console.log(`    Status: ${q.status}`);
    console.log(`    Total Amount: ₹${q.totalAmount}`);
    console.log(`    Line Items: ${JSON.stringify(q.lineItems?.map((l: any) => ({ desc: l.description || l.name, qty: l.quantity || l.qty, price: l.unitPrice || l.price, taxRate: l.taxRate })))}`);
  }

  // 3. Projects
  const projects = await db.collection("projects").find({
    tenantId,
    name: { $regex: /^PREVIEW_AI_TEST_/ },
  }).toArray();

  console.log(`\n[3] PROJECTS (found ${projects.length}):`);
  const projectIds = projects.map(p => p._id);
  const projectIdStrings = projects.map(p => String(p._id));
  for (const p of projects) {
    console.log(`  - ID: ${p._id}`);
    console.log(`    Name: ${p.name}`);
    console.log(`    PartnerId (Customer FK): ${p.partnerId}`);
    console.log(`    Status: ${p.status}`);
    console.log(`    Tenant: ${p.tenantId}`);
  }

  // 4. Admin Tasks (collection: "tasks", field: project)
  const tasks = await db.collection("tasks").find({
    tenantId,
    $or: [
      { project: { $in: [...projectIds, ...projectIds.map(id => new mongoose.Types.ObjectId(id))] } },
      { projectId: { $in: [...projectIds, ...projectIdStrings] } },
      { title: { $regex: /Site Survey/ } },
    ],
  }).toArray();

  console.log(`\n[4] ADMIN TASKS (found ${tasks.length} in collection "tasks"):`);
  for (const t of tasks) {
    console.log(`  - ID: ${t._id}`);
    console.log(`    Title: ${t.title}`);
    console.log(`    Project (FK): ${t.project || t.projectId}`);
    console.log(`    Priority: ${t.priority}`);
    console.log(`    Status: ${t.status}`);
    console.log(`    Tenant: ${t.tenantId}`);
  }

  // 5. Sales Orders
  const custObjectIds = custIds.map(id => (typeof id === "string" ? new mongoose.Types.ObjectId(id) : id));
  const allCustLookups = [...custIds, ...custIdStrings, ...custObjectIds];

  const orders = await db.collection("saleorders").find({
    tenantId,
    $or: [
      { "header.partnerId": { $in: allCustLookups } },
      { customerId: { $in: allCustLookups } },
      { "orderLines.name": { $regex: /Sensor Hub/i } },
      { "orderLines.description": { $regex: /Sensor Hub/i } },
    ],
  }).toArray();

  console.log(`\n[5] SALES ORDERS (found ${orders.length}):`);
  for (const o of orders) {
    console.log(`  - ID: ${o._id}`);
    console.log(`    Number: ${o.header?.name || o.orderNumber}`);
    console.log(`    PartnerId (Customer FK): ${o.header?.partnerId || o.customerId}`);
    console.log(`    Status: ${o.salesOrderStatus || o.status}`);
    console.log(`    Total Amount: ₹${o.totals?.amountTotal}`);
    console.log(`    Lines: ${JSON.stringify(o.orderLines?.map((l: any) => ({ name: l.name || l.description, qty: l.productQty || l.quantity || l.qty, price: l.priceUnit || l.unitPrice, taxRate: l.taxRate })))}`);
  }

  // 6. Invoices
  const invoices = await db.collection("salesinvoices").find({
    tenantId,
    $or: [
      { customerId: { $in: allCustLookups } },
      { "lineItems.description": { $regex: /Sensor Hub/i } },
      { "lineItems.name": { $regex: /Sensor Hub/i } },
    ],
  }).toArray();

  console.log(`\n[6] SALES INVOICES (found ${invoices.length}):`);
  for (const inv of invoices) {
    console.log(`  - ID: ${inv._id}`);
    console.log(`    Number: ${inv.invoiceNumber || inv.name}`);
    console.log(`    CustomerId (FK): ${inv.customerId}`);
    console.log(`    Status: ${inv.status}`);
    console.log(`    Total Amount: ₹${inv.totalAmount}`);
    console.log(`    Lines: ${JSON.stringify(inv.lineItems?.map((l: any) => ({ desc: l.description || l.name, qty: l.quantity || l.qty, price: l.unitPrice, taxRate: l.taxRate })))}`);
  }

  // 7. CRM Audit Logs
  const auditLogs = await db.collection("crmauditlogs").find({
    tenantId,
    $or: [
      { record_id: { $in: [...custIds.map(String), ...projectIds.map(String)] } },
      { new_value: { $regex: /PREVIEW_AI_TEST_/ } },
    ],
  }).toArray();

  console.log(`\n[7] CRM AUDIT LOGS (found ${auditLogs.length}):`);
  for (const a of auditLogs) {
    console.log(`  - Action: ${a.action} | Type: ${a.record_type} | ID: ${a.record_id} | Value: ${a.new_value}`);
  }

  console.log(`\n======================================================`);
  console.log(`END READ-ONLY VERIFICATION`);
  console.log(`======================================================\n`);

  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Verification failed:", err);
  process.exit(1);
});

