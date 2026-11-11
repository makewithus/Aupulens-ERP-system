/**
 * C-24 source check: the signup redirect carries the auto-login token and email in the URL fragment (never sent to
 * a server, never in access logs), and /autologin reads them from the fragment once and clears it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

const read = (p: string) => readFileSync(path.resolve(__dirname, "../..", p), "utf8");

describe("signup auto-login token stays out of the query string (C-24)", () => {
  const signup = read("app/onboarding/signup/page.tsx");
  const autologin = read("app/autologin/page.tsx");

  it("signup page puts token and email in the fragment, after session_active", () => {
    expect(signup).toContain("?session_active=true#autologin=${encodeURIComponent(data.tempToken)}&email=${encodeURIComponent(form.email)}");
    expect(signup).not.toMatch(/[?&]autologin=/);
  });

  it("autologin page reads the fragment, clears it, and no longer reads the query", () => {
    expect(autologin).toContain("window.location.hash");
    expect(autologin).toContain("window.history.replaceState");
    expect(autologin).not.toContain("useSearchParams");
    expect(autologin).not.toMatch(/searchParams\.get\("autologin"\)/);
  });
});
