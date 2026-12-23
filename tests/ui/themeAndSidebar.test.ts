import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ACCENTS, DARK_MODES, useThemeStore } from "@/store/themeStore";
import { FINANCE_NATIVE_ITEM_COUNT, financeNativeSidebarConfig } from "@/config/sidebar/financeNative";

describe("ui-kit a3872e16 theme modes and 14-item Finance sidebar", () => {
  it("supports midnight/long/dusk dark modes and ink/blue/teal/purple accents; picking a dark mode switches to dark", () => {
    expect(DARK_MODES).toEqual(["midnight", "long", "dusk"]);
    expect(ACCENTS).toEqual(["ink", "blue", "teal", "purple"]);

    const store = useThemeStore.getState();
    store.setTheme("light");
    expect(useThemeStore.getState().theme).toBe("light");

    store.setDarkMode("long");
    expect(useThemeStore.getState().theme).toBe("dark");
    expect(useThemeStore.getState().darkMode).toBe("long");

    store.setAccent("teal");
    expect(useThemeStore.getState().accent).toBe("teal");

    // Reset defaults for isolation.
    store.setDarkMode("midnight");
    store.setAccent("ink");
  });

  it("exposes 14 Finance native sidebar items with Setup pinned bottom and real app routes", () => {
    expect(FINANCE_NATIVE_ITEM_COUNT).toBe(14);
    const items = financeNativeSidebarConfig.flatMap((s) => s.items);
    expect(items).toHaveLength(14);
    expect(items.every((i) => !i.href.includes("ai-operations"))).toBe(true);

    const pinned = financeNativeSidebarConfig.filter((s) => s.pinned);
    expect(pinned).toHaveLength(1);
    expect(pinned[0].items.map((i) => i.title)).toEqual(["Setup"]);

    const appDir = path.resolve(process.cwd(), "app");
    const routeExists = (segments: string[], dir: string): boolean => {
      if (segments.length === 0) return fs.existsSync(path.join(dir, "page.tsx"));
      const [head, ...rest] = segments;
      const direct = path.join(dir, head);
      if (fs.existsSync(direct) && routeExists(rest, direct)) return true;
      return fs.readdirSync(dir, { withFileTypes: true }).some(
        (d) => d.isDirectory() && d.name.startsWith("[") && d.name.endsWith("]") && routeExists(rest, path.join(dir, d.name)),
      );
    };
    for (const item of items) {
      const segments = item.href.split("?")[0].replace(/^\/+/, "").split("/").filter(Boolean);
      expect(routeExists(segments, appDir), `Missing route for ${item.title}: ${item.href}`).toBe(true);
    }
  });

  it("keeps dark-mode tertiary and accent tokens at WCAG AA >= 4.5:1", () => {
    const css = fs.readFileSync(path.resolve(process.cwd(), "app/globals.css"), "utf8").replace(/\r\n/g, "\n");
    const lum = (hex: string) => {
      const n = parseInt(hex.slice(1), 16);
      const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a: string, b: string) => {
      const [la, lb] = [lum(a), lum(b)];
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    const block = (sel: string) => {
      const i = css.indexOf(sel);
      expect(i, `Missing CSS block ${sel}`).toBeGreaterThan(-1);
      return css.slice(i, css.indexOf("}", i));
    };
    const varHex = (src: string, name: string) => {
      const m = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(src);
      expect(m, `Missing ${name}`).toBeTruthy();
      return m![1];
    };
    for (const sel of ['.dark {', '.dark[data-dark="long"] {', '.dark[data-dark="dusk"] {']) {
      const b = block(sel);
      const card = varHex(b, "--card");
      expect(ratio(varHex(b, "--foreground"), card)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(varHex(b, "--muted-foreground"), card)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(varHex(b, "--tertiary-foreground"), card)).toBeGreaterThanOrEqual(4.5);
    }
    // F51: text also sits on --accent fills (hover, active menu item, badges), including the picked colour theme.
    const hue = (sel: string) => varHex(block(sel), "--brand-accent");
    const own = (dark: string, accent: string) => {
      const sel = `.dark[data-dark="${dark}"][data-accent="${accent}"]`;
      return css.includes(sel) ? hue(sel) : hue(`.dark[data-accent="${accent}"]`);
    };
    const root = ":root {\n  --radius: 0rem;";
    for (const [sel, dark] of [[root, ""], [".dark {", "midnight"], ['.dark[data-dark="long"] {', "long"], ['.dark[data-dark="dusk"] {', "dusk"]]) {
      const b = block(sel);
      const fill = varHex(b, "--accent");
      const texts = [varHex(b, "--muted-foreground"), varHex(b, "--tertiary-foreground"),
        ...["blue", "teal", "purple"].map((a) => (dark ? own(dark, a) : hue(`:root[data-accent="${a}"]`)))];
      for (const text of texts) expect(ratio(text, fill), `${text} on ${fill} (${dark || "light"})`).toBeGreaterThanOrEqual(4.5);
    }
    for (const [sel, fg] of [
      [':root[data-accent="blue"]', "#f2f2f2"],
      [':root[data-accent="teal"]', "#f2f2f2"],
      [':root[data-accent="purple"]', "#f2f2f2"],
      ['.dark[data-accent="blue"]', "#0a0a0a"],
      ['.dark[data-accent="teal"]', "#0a0a0a"],
      ['.dark[data-accent="purple"]', "#0a0a0a"],
    ] as const) {
      expect(ratio(fg, varHex(block(sel), "--brand-accent"))).toBeGreaterThanOrEqual(4.5);
    }
  });
});
