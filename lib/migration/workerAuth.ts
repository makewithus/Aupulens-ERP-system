/**
 * Auth for the migration worker's own chained call (§65 MIG-01, MIG-10). The worker
 * re-invokes POST /api/migration/batches/:id/worker (v1) or /api/migration/v2/worker
 * with no browser session, so it carries CRON_SECRET in this header. Edge-safe (middleware imports it): no
 * Node or model imports. Unset or empty CRON_SECRET means the call is refused.
 */

export const MIGRATION_WORKER_SECRET_HEADER = "x-migration-worker-secret";

// v1 batch chain, and the v2 project worker (MIG-10).
const WORKER_PATH_RE = /^\/api\/migration\/(?:batches\/[^/]+\/worker|v2\/worker)$/;

export function isMigrationWorkerPath(pathname: string): boolean {
  return WORKER_PATH_RE.test(pathname);
}

/** Constant-time compare against CRON_SECRET; false when the secret is not configured. */
export function isValidMigrationWorkerSecret(value: string | null | undefined): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || !value || value.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i += 1) diff |= secret.charCodeAt(i) ^ value.charCodeAt(i);
  return diff === 0;
}
