import { APP_ROOT_DOMAIN, APP_BASE_URL } from "@/lib/config";

/**
 * Extract tenant subdomain from a hostname. Returns null on root domain,
 * `.vercel.app` hosts, or non-root custom hosts treated as root app.
 * Edge-safe (no Node/DB imports).
 */
export function getTenantFromHost(rawHostname: string): string | null {
  const hostname = rawHostname.split(":")[0]?.toLowerCase() ?? "";
  if (!hostname || hostname.endsWith(".vercel.app")) {
    return null;
  }

  if (hostname === APP_ROOT_DOMAIN || hostname === `www.${APP_ROOT_DOMAIN}`) {
    return null;
  }

  try {
    const baseHost = new URL(APP_BASE_URL).hostname.toLowerCase();
    if (hostname === baseHost || hostname === `www.${baseHost}`) {
      return null;
    }
  } catch {
    // Ignore invalid APP_BASE_URL
  }

  const rootDomainSuffix = `.${APP_ROOT_DOMAIN}`;
  if (hostname.endsWith(rootDomainSuffix)) {
    const subdomain = hostname.slice(0, -rootDomainSuffix.length);
    if (subdomain && subdomain !== "www") {
      return subdomain;
    }
  }

  if (hostname.endsWith(".localhost")) {
    const subdomain = hostname.replace(".localhost", "");
    if (subdomain && subdomain !== "www") {
      return subdomain;
    }
  }

  const hostParts = hostname.split(".");
  if (hostname.includes("localhost") && hostParts.length >= 2) {
    if (hostParts[0] && hostParts[0] !== "localhost") {
      return hostParts[0];
    }
  }

  return null;
}

export function normalizeSubdomainSlug(value: string): string {
  return value.trim().toLowerCase();
}

export function isValidSubdomainSlug(value: string): boolean {
  return /^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/.test(value);
}

