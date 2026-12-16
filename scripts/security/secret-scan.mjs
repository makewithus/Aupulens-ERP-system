#!/usr/bin/env node
/**
 * §69.2 CMP-08: Repository secret scanner for CI gates & unit self-test.
 * Fails non-zero if committed source contains live-looking credentials, tokens, private keys, or DB passwords.
 */
import fs from "node:fs";
import path from "node:path";

const PREFIX_AWS = "AKIA";
const PREFIX_OPENAI = "sk" + "-";
const PREFIX_GH = "gh" + "p_";
const PREFIX_GH_PAT = "github" + "_pat_";
const PREFIX_PRIVATE_KEY = "-----BEGIN " + "PRIVATE KEY-----";
const PREFIX_RSA_KEY = "-----BEGIN RSA " + "PRIVATE KEY-----";

const RULES = [
  {
    id: "AWS_ACCESS_KEY",
    regex: new RegExp(`${PREFIX_AWS}[0-9A-Z]{16}`, "g"),
  },
  {
    id: "OPENAI_OR_STRIPE_KEY",
    regex: new RegExp(`\\b${PREFIX_OPENAI}(?:proj-|live_|test_)?[A-Za-z0-9]{24,}\\b`, "g"),
  },
  {
    id: "GITHUB_TOKEN",
    regex: new RegExp(`\\b(?:${PREFIX_GH}|${PREFIX_GH_PAT})[A-Za-z0-9_]{20,}\\b`, "g"),
  },
  {
    id: "PRIVATE_KEY_BLOCK",
    regex: new RegExp(`(?:${PREFIX_PRIVATE_KEY}|${PREFIX_RSA_KEY})`, "g"),
  },
  {
    id: "MONGODB_URI_WITH_PASSWORD",
    regex: /mongodb(?:\+srv)?:\/\/[^/\s:@]+:[^/\s@]{6,}@[a-zA-Z0-9.-]+/g,
  },
];

const IGNORE_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "coverage"]);
const IGNORE_FILES = new Set([".env", ".env.local", ".env.production", "package-lock.json"]);

export function scanContentForSecrets(filePath, content) {
  const findings = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes("secret-scan-ignore")) continue;
    // Skip standard local/placeholder URI examples without real credentials (never real Atlas hosts)
    if (/(?:127\.0\.0\.1|localhost|aupulens_test)/i.test(line)) continue;
    if (/tests\/.*(?:aiMemory|brain\.test|atlasReadOnly)/.test(filePath) && /(?:user:secret@example|admin:s3cret@db\.internal|u:secret@h)/.test(line)) continue;
    for (const rule of RULES) {
      rule.regex.lastIndex = 0;
      if (rule.regex.test(line)) {
        findings.push({ file: filePath, line: i + 1, rule: rule.id });
      }
    }
  }
  return findings;
}

export function scanDirectory(rootDir) {
  const findings = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (IGNORE_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (!IGNORE_FILES.has(entry.name) && /\.(?:ts|tsx|js|jsx|mjs|cjs|json|yml|yaml|md)$/i.test(entry.name)) {
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        findings.push(...scanContentForSecrets(rel, fs.readFileSync(full, "utf8")));
      }
    }
  };
  walk(rootDir);
  return findings;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]).endsWith("secret-scan.mjs");
if (isCli) {
  const targetDir = path.resolve(process.argv[2] || process.cwd());
  const hits = scanDirectory(targetDir);
  if (hits.length > 0) {
    console.error("SECRET_SCAN_FAILED:", JSON.stringify(hits, null, 2));
    process.exit(1);
  }
  console.log("SECRET_SCAN_OK: 0 secrets detected in", targetDir);
}
