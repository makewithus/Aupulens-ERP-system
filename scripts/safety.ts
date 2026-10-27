/**
 * Guard for scripts that write to MongoDB. Call it BEFORE connecting.
 *
 * - Every guarded script requires `--confirm-db=<database name>` matching the database in MONGODB_URI, so a
 *   script never silently runs against whatever .env happens to point at.
 * - `devOnly` scripts (seeders, demo resets, plan switches for the demo tenant) additionally refuse any
 *   production marker, a URI without an explicit database name, and any database whose name is not
 *   recognisably non-production. When in doubt they refuse (fail closed).
 * - `productionOverrideFlag` is for development-only scripts that overwrite configuration but have a rare,
 *   approved production use (see the script's header for the approval steps). Only when that exact flag is
 *   passed are the development-only checks lifted; `--confirm-db` is still required.
 */
export function assertScriptTarget(
  { devOnly, productionOverrideFlag }: { devOnly: boolean; productionOverrideFlag?: string },
  env: Record<string, string | undefined> = process.env,
  argv: string[] = process.argv,
): string {
  const uri = env.MONGODB_URI;
  if (!uri) throw new Error("Refusing to run: MONGODB_URI is not set.");
  // Never print the URI itself: it contains credentials.
  const dbName = /^mongodb(?:\+srv)?:\/\/[^/]+\/([^?]*)/.exec(uri)?.[1];
  const overridden = Boolean(productionOverrideFlag && argv.includes(productionOverrideFlag));
  if (overridden) console.warn(`WARNING: ${productionOverrideFlag} given — development-only checks lifted; this run may overwrite existing configuration.`);
  if (devOnly && !overridden) {
    if ([env.NODE_ENV, env.VERCEL_ENV, env.APP_ENV].includes("production")) {
      throw new Error("Refusing to run a development-only script in a production environment.");
    }
    if (!dbName) throw new Error("Refusing to run: MONGODB_URI must name its database explicitly for development-only scripts.");
    if (!/(?:^|[_-])(?:test|dev|demo|qa|local|staging|sandbox)(?:[_-]|$)/i.test(decodeURIComponent(dbName))) {
      throw new Error(`Refusing to run a development-only script against database "${decodeURIComponent(dbName)}": its name is not recognisably non-production.`);
    }
  }
  const target = decodeURIComponent(dbName || "test"); // mongoose's default database when none is named
  const confirmed = argv.find((a) => a.startsWith("--confirm-db="))?.slice("--confirm-db=".length);
  if (confirmed !== target) throw new Error(`Refusing to run: re-run with --confirm-db=${target} to confirm the target database.`);
  console.log(`Target database confirmed: ${target}`);
  return target;
}
