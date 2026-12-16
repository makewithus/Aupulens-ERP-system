import { runCommandEvalSuite } from "@/lib/commands/evals";

const report = runCommandEvalSuite();
for (const s of report.suites) {
  const status = s.ok ? "PASS" : "FAIL";
  console.log(`[${status}] ${s.suite}: ${s.passed}/${s.total} (score=${s.score}, min=${s.threshold})`);
  if (s.failures.length > 0) {
    console.error(`  Failures:`, s.failures);
  }
}

if (!report.ok) {
  console.error("COMMAND_EVAL_GATE_FAILED");
  process.exit(1);
}
console.log("COMMAND_EVAL_GATE_PASSED");

