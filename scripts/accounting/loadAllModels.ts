import fs from "node:fs";
import path from "node:path";

/** Imports every model file so `accountReferencePaths` sees every schema that stores an Account id (ACC-07 apply). */
export async function loadAllModels(root = path.resolve(__dirname, "../../models")) {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.ts$/.test(e.name) && !/\.d\.ts$|\.test\.ts$/.test(e.name)) files.push(p);
    }
  };
  walk(root);
  for (const f of files.sort()) await import(f);
  return files.length;
}
