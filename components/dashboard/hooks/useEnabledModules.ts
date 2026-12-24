"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { normalizeModuleList, type TenantModuleKey } from "@/lib/modules/visibility";
import { isAdminRole } from "@/lib/navigation/roleAccess";
import { cachedFetch, peekCachedJson } from "@/lib/api/cachedFetch";

const cachedModules = new Map<string, TenantModuleKey[]>();
const inflight = new Map<string, Promise<TenantModuleKey[]>>();

function storageKey(tenantId: string) {
  return `aupulens:enabled-modules:${tenantId}`;
}

function readCachedModules(tenantId: string): TenantModuleKey[] | null {
  const memoryValue = cachedModules.get(tenantId);
  if (memoryValue) return memoryValue;
  if (typeof window === "undefined") return null;

  try {
    const stored = normalizeModuleList(JSON.parse(sessionStorage.getItem(storageKey(tenantId)) ?? "[]"));
    if (stored.length) {
      cachedModules.set(tenantId, stored);
      return stored;
    }
  } catch {
    try {
      sessionStorage.removeItem(storageKey(tenantId));
    } catch {
      // Session storage is an optimization only.
    }
  }
  return null;
}

function cacheModules(tenantId: string, modules: TenantModuleKey[]) {
  cachedModules.set(tenantId, modules);
  if (typeof window !== "undefined") {
    try {
      sessionStorage.setItem(storageKey(tenantId), JSON.stringify(modules));
    } catch {
      // Session storage can be unavailable in privacy-restricted contexts.
    }
  }
}

async function fetchEnabledModules(tenantId: string, role?: string): Promise<TenantModuleKey[]> {
  const pending = inflight.get(tenantId);
  if (pending) return pending;

  const request = (async () => {
    // The admin settings routes refuse everyone else.
    if (!isAdminRole(role)) {
      const res = await cachedFetch("/api/v2/navigation/modules", undefined, { ttl: 120_000 });
      if (!res.ok) throw new Error(`Could not load the company's modules (${res.status})`);
      return normalizeModuleList((await res.json())?.data?.modules);
    }
    const settingsRes = await cachedFetch("/api/admin/org-settings", undefined, { ttl: 120_000 });
    if (settingsRes.ok) {
      const payload = await settingsRes.json();
      const modules = normalizeModuleList(payload?.data?.settings?.enabledModules ?? payload?.data?.entitlements?.modules);
      if (modules.length) return modules;
    }

    const entitlementRes = await cachedFetch("/api/admin/entitlements", undefined, { ttl: 120_000 });
    if (entitlementRes.ok) {
      const payload = await entitlementRes.json();
      const modules = normalizeModuleList(payload?.data?.modules ?? payload?.modules);
      if (modules.length) return modules;
    }

    return [];
  })()
    .then((modules) => {
      cacheModules(tenantId, modules);
      return modules;
    })
    .finally(() => {
      inflight.delete(tenantId);
    });

  inflight.set(tenantId, request);
  return request;
}

export function useEnabledModules(shouldLoad: boolean) {
  const { data: session } = useSession();
  const tenantId = session?.user?.tenantId;
  const role = session?.user?.role;
  const [modules, setModules] = useState<TenantModuleKey[] | null>(null);
  const [loaded, setLoaded] = useState(!shouldLoad);
  const useClientLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

  useClientLayoutEffect(() => {
    if (!shouldLoad) {
      setModules(null);
      setLoaded(true);
      return;
    }

    if (!tenantId) return;

    let cancelled = false;
    const priorModules =
      readCachedModules(tenantId) ??
      (() => {
        const warmSettings = peekCachedJson<any>("/api/admin/org-settings");
        const fromWarm = normalizeModuleList(
          warmSettings?.data?.settings?.enabledModules ?? warmSettings?.data?.entitlements?.modules
        );
        return fromWarm.length ? fromWarm : null;
      })();
    if (priorModules) {
      setModules(priorModules);
      setLoaded(true);
    } else {
      setLoaded(false);
    }

    const refresh = () => fetchEnabledModules(tenantId, role)
      .then((nextModules) => {
        if (cancelled) return;
        setModules(nextModules);
        setLoaded(true);
      })
      .catch(() => {
        if (cancelled) return;
        // Keep the last confirmed module list through a transient outage. A
        // first-load failure remains unresolved rather than pretending that a
        // tenant has a different entitlement set.
        if (priorModules) {
          setModules(priorModules);
          setLoaded(true);
        }
      });

    void refresh();
    window.addEventListener("focus", refresh);

    return () => {
      cancelled = true;
      window.removeEventListener("focus", refresh);
    };
  }, [shouldLoad, tenantId, role]);

  return { enabledModules: modules, loaded };
}
