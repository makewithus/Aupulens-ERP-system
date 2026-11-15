/** QA-04: the Atlas verification scripts never use the application credential and refuse write-capable users. No DB. */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pickReadOnlyUri, writeActionsIn } from "../../scripts/atlasReadOnly";

describe("Atlas verification scripts: read-only credential guard (QA-04)", () => {
  it("refuses when ATLAS_READONLY_URI is missing, even if MONGODB_URI is set", () => {
    expect(pickReadOnlyUri({ MONGODB_URI: "mongodb+srv://app" } as any)).toHaveProperty("error");
    expect(pickReadOnlyUri({ ATLAS_READONLY_URI: "  " } as any)).toHaveProperty("error");
  });

  it("refuses when ATLAS_READONLY_URI is the application's MONGODB_URI", () => {
    expect(pickReadOnlyUri({ MONGODB_URI: "mongodb+srv://same", ATLAS_READONLY_URI: "mongodb+srv://same" } as any)).toHaveProperty("error");
  });

  it("accepts a dedicated read-only URI and never echoes a credential in its errors", () => {
    expect(pickReadOnlyUri({ MONGODB_URI: "mongodb+srv://app", ATLAS_READONLY_URI: "mongodb+srv://ro" } as any)).toEqual({ uri: "mongodb+srv://ro" });
    const refused = pickReadOnlyUri({ MONGODB_URI: "mongodb+srv://u:secret@h", ATLAS_READONLY_URI: "mongodb+srv://u:secret@h" } as any);
    expect(JSON.stringify(refused)).not.toContain("secret");
  });

  it("detects write privileges and passes a find-only user", () => {
    expect(writeActionsIn([{ actions: ["find", "listCollections"] }])).toEqual([]);
    expect(writeActionsIn([{ actions: ["find", "insert"] }, { actions: ["update", "remove", "insert"] }])).toEqual(["insert", "remove", "update"]);
  });

  it("every scripts/verify-atlas-*.ts connects only through the guard", () => {
    const dir = join(__dirname, "../../scripts");
    const files = readdirSync(dir).filter((f) => /^verify-atlas-.*\.ts$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(11);
    for (const f of files) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src, f).toContain("connectAtlasReadOnly()");
      expect(src, f).not.toMatch(/mongoose\.connect\(|MongoClient|process\.env\.MONGODB_URI/);
    }
  });
});
