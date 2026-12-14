import fs from "node:fs";
import path from "node:path";
import { defineConfig, chromium } from "@playwright/test";

function resolveExecutablePath(): string | undefined {
  try {
    const defaultBin = chromium.executablePath();
    if (defaultBin && fs.existsSync(defaultBin)) return defaultBin;
  } catch {
    // ignore
  }
  const winChrome = path.join(
    process.env.ProgramFiles || "C:\\Program Files",
    "Google",
    "Chrome",
    "Application",
    "chrome.exe",
  );
  if (fs.existsSync(winChrome)) return winChrome;
  return undefined;
}

const executablePath = resolveExecutablePath();

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 30_000,
  fullyParallel: false,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL || "http://127.0.0.1:3009",
    headless: true,
    launchOptions: executablePath ? { executablePath } : undefined,
  },
});

