/**
 * Last user activity, shared across every tab of this browser. Signing out ends the session for all tabs, so an idle tab
 * must not decide alone: one tab left open would sign the user out of the tab they are working in (B10).
 */
const KEY = "aupulens:last-activity";

export function markActivity(now = Date.now()) {
  try {
    localStorage.setItem(KEY, String(now));
  } catch {
    // Storage blocked: this tab's own timer still applies.
  }
}

/** The most recent activity known to any tab, never earlier than this tab's own. */
export function latestActivity(ownActivity: number) {
  try {
    return Math.max(ownActivity, Number(localStorage.getItem(KEY)) || 0);
  } catch {
    return ownActivity;
  }
}

export const SESSION_ACTIVITY_KEY = KEY;

/** True only when no tab has seen activity for the whole timeout. */
export const isIdle = (ownActivity: number, timeoutMs: number, now = Date.now()) => now - latestActivity(ownActivity) >= timeoutMs;

/** Far longer than any AI request can run. A stuck request must not keep an idle session alive for ever. */
export const LOADING_KEEPALIVE_LIMIT_MS = 5 * 60 * 1000;

/** Waiting for an AI answer counts as activity, up to the limit. Returns the function that stops it. */
export function keepAliveWhileLoading() {
  const startedAt = Date.now();
  markActivity();
  const timer = setInterval(() => {
    if (Date.now() - startedAt >= LOADING_KEEPALIVE_LIMIT_MS) clearInterval(timer);
    else markActivity();
  }, 30_000);
  return () => {
    clearInterval(timer);
    markActivity();
  };
}
