import { runAstraCapabilityAndEvalReport } from "../lib/agents/proactive/astraEval";

const report = runAstraCapabilityAndEvalReport();
console.log(JSON.stringify(report, null, 2));
if (!report.switchGate.allPassed) {
  process.exitCode = 1;
}

