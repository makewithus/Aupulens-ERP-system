/**
 * B10: signing out ends the session in every tab, so an idle tab must see activity from the tab in use.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { isIdle, keepAliveWhileLoading, latestActivity, LOADING_KEEPALIVE_LIMIT_MS, markActivity } from "@/lib/auth/sessionActivity";
import { runErpAssistant, SESSION_EXPIRED_MESSAGE } from "@/lib/ai/erpAssistantClient";

const store = new Map<string, string>();
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
const NINE_MINUTES_AGO = 1_000_000, NOW = NINE_MINUTES_AGO + 9 * 60 * 1000;

beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", storage);
});

describe("activity shared between tabs", () => {
  it("an idle tab sees another tab's activity", () => {
    markActivity(NOW);
    expect(latestActivity(NINE_MINUTES_AGO)).toBe(NOW);
  });

  it("with no other tab, a tab keeps its own time", () => {
    expect(latestActivity(NINE_MINUTES_AGO)).toBe(NINE_MINUTES_AGO);
  });

  it("older shared activity never moves a tab backwards", () => {
    markActivity(NINE_MINUTES_AGO);
    expect(latestActivity(NOW)).toBe(NOW);
  });

  it("if storage is blocked, the tab still works alone", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } });
    expect(() => markActivity(NOW)).not.toThrow();
    expect(latestActivity(NINE_MINUTES_AGO)).toBe(NINE_MINUTES_AGO);
  });

  it("nothing outside this storage key is read as activity", () => {
    store.set("unrelated", String(NOW));
    expect(latestActivity(NINE_MINUTES_AGO)).toBe(NINE_MINUTES_AGO);
  });
});

describe("idle timeout", () => {
  const TIMEOUT = 9 * 60 * 1000;

  it("a tab idle past the timeout stays signed in while another tab is in use", () => {
    markActivity(NOW - 1000);
    expect(isIdle(NINE_MINUTES_AGO, TIMEOUT, NOW)).toBe(false);
  });

  it("genuine idleness in every tab still expires, at exactly the timeout", () => {
    markActivity(NINE_MINUTES_AGO);
    expect(isIdle(NINE_MINUTES_AGO, TIMEOUT, NOW)).toBe(true);
    expect(isIdle(NINE_MINUTES_AGO, TIMEOUT, NOW - 1)).toBe(false);
  });
});

describe("waiting for an AI answer", () => {
  const shared = () => Number(store.get("aupulens:last-activity"));
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => vi.useRealTimers());

  it("counts as activity for the whole wait, and once more when it ends", () => {
    const stop = keepAliveWhileLoading();
    vi.advanceTimersByTime(2 * 60 * 1000);
    expect(shared()).toBe(NOW + 2 * 60 * 1000);
    vi.advanceTimersByTime(10_000);
    stop();
    expect(shared()).toBe(NOW + 2 * 60 * 1000 + 10_000);
  });

  it("stops at the limit, so a stuck request can't keep an idle session alive", () => {
    keepAliveWhileLoading();
    vi.advanceTimersByTime(LOADING_KEEPALIVE_LIMIT_MS + 20 * 60 * 1000);
    expect(shared()).toBeLessThan(NOW + LOADING_KEEPALIVE_LIMIT_MS);
    expect(isIdle(0, 9 * 60 * 1000)).toBe(true);
  });
});

describe("an expired session during a question", () => {
  it("says so in the chat, not a generic error", async () => {
    vi.stubGlobal("fetch", async () => ({ status: 401, ok: false, json: async () => ({ error: "Unauthorized" }) }));
    expect(await runErpAssistant({ text: "hi", module: "admin", requestId: "r1" })).toEqual({ handled: true, message: SESSION_EXPIRED_MESSAGE });
  });
});
