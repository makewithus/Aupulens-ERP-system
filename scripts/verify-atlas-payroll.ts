import "dotenv/config";
import dns from "node:dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);
import mongoose from "mongoose";
import { connectAtlasReadOnly } from "./atlasReadOnly";

async function main() {
  console.log("Connecting to MongoDB Atlas with the read-only ATLAS_READONLY_URI user...");
  await connectAtlasReadOnly(); // QA-04: dedicated read-only user only
  const db = mongoose.connection.db!;
  console.log("Connected successfully to DB:", db.databaseName);

  const collections = (await db.listCollections().toArray()).map(c => c.name);

  // 1. Employees
  const empColl = db.collection("employees");
  const empCount = await empColl.countDocuments();
  console.log(`\n--- EMPLOYEES: Total = ${empCount} ---`);
  const empIndexes = await empColl.indexes();
  console.log("Employee Indexes:", empIndexes.map(i => i.name));
  const employeesByTenant = await empColl.aggregate([
    { $group: { _id: "$tenantId", count: { $sum: 1 } } }
  ]).toArray();
  console.log("Employees by tenant:", employeesByTenant);

  const sampleEmps = await empColl.find({}).limit(5).toArray();
  for (const emp of sampleEmps) {
    console.log(`Emp: ${emp.employeeCode} | Name: ${emp.firstName} ${emp.lastName} | Tenant: ${emp.tenantId} | Status: ${emp.lifecycleStatus} | Basic: ₹${emp.salary?.basic} | Gross: ₹${emp.salary?.grossSalary} | Net: ₹${emp.salary?.netSalary}`);
  }

  // 2. Attendance
  const attColl = db.collection("attendances");
  const attCount = await attColl.countDocuments();
  console.log(`\n--- ATTENDANCE: Total = ${attCount} ---`);
  const attIndexes = await attColl.indexes();
  console.log("Attendance Indexes:", attIndexes.map(i => i.name));
  const attByTenant = await attColl.aggregate([
    { $group: { _id: "$tenantId", count: { $sum: 1 }, lockedCount: { $sum: { $cond: ["$isLocked", 1, 0] } } } }
  ]).toArray();
  console.log("Attendance by tenant:", attByTenant);

  // 3. Payrolls
  const prColl = db.collection("payrolls");
  const prCount = await prColl.countDocuments();
  console.log(`\n--- PAYROLLS: Total = ${prCount} ---`);
  const prIndexes = await prColl.indexes();
  console.log("Payroll Indexes:", prIndexes.map(i => i.name));
  const prByTenant = await prColl.aggregate([
    { $group: { _id: "$tenantId", count: { $sum: 1 } } }
  ]).toArray();
  console.log("Payrolls by tenant:", prByTenant);

  const payrolls = await prColl.find({}).toArray();
  for (const pr of payrolls) {
    console.log(`Payroll: ${pr.payrollCode} | Tenant: ${pr.tenantId} | Period: ${pr.payrollPeriod?.month}/${pr.payrollPeriod?.year} | Status: ${pr.status} | Gross: ₹${pr.totals?.totalGross} | Ded: ₹${pr.totals?.totalDeductions} | Net: ₹${pr.totals?.totalNet}`);
    console.log(`  Lines: ${pr.lineItems?.length} | Expense JE: ${pr.salaryExpenseJournalId} | Disb JE: ${pr.disbursementJournalId}`);
  }

  // 4. Departments
  const deptColl = db.collection("departments");
  const deptCount = await deptColl.countDocuments();
  console.log(`\n--- DEPARTMENTS: Total = ${deptCount} ---`);
  const depts = await deptColl.find({}).toArray();
  for (const d of depts) {
    console.log(`Dept: ${d.code} - ${d.name} | Tenant: ${d.tenantId}`);
  }

  // 5. Leave Requests
  const leaveColl = db.collection("leaverequests");
  const leaveCount = await leaveColl.countDocuments();
  console.log(`\n--- LEAVE REQUESTS: Total = ${leaveCount} ---`);

  // 6. Check Salary / Payroll Journal Entries in journalentries
  const jeColl = db.collection("journalentries");
  const payrollJEs = await jeColl.find({
    $or: [
      { "header.name": { $regex: /PAYROLL|DISB/i } },
      { "header.ref": { $regex: /^PR-/i } }
    ]
  }).toArray();
  console.log(`\n--- PAYROLL JOURNAL ENTRIES: Total = ${payrollJEs.length} ---`);
  for (const je of payrollJEs) {
    console.log(`JE: ${je.header?.name} | Voucher: ${je.voucherType} | Status: ${je.status} | Total: ₹${je.totals?.amountTotal} | Ref: ${je.header?.ref}`);
    if (je.lineIds) {
      for (const line of je.lineIds) {
        console.log(`   Line: Dr ₹${line.debit} / Cr ₹${line.credit} | Account: ${line.accountId} | Label: ${line.label}`);
      }
    }
  }

  await mongoose.disconnect();
  console.log("\nAtlas read-only check complete.");
}

main().catch(err => {
  console.error("Error during Atlas inspection:", err);
  process.exit(1);
});
