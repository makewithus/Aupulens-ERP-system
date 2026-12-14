"use client";

import { useEffect, useState } from "react";

let cachedNativeNav: boolean | null = null;

export function clearNativeFinanceNavCache() {
  cachedNativeNav = null;
}

export function useNativeFinanceNav(enabled: boolean): boolean {
  const [nativeNav, setNativeNav] = useState<boolean>(() =>
    enabled && cachedNativeNav !== null ? cachedNativeNav : false,
  );

  useEffect(() => {
    if (!enabled) {
      setNativeNav(false);
      return;
    }
    if (cachedNativeNav !== null) {
      setNativeNav(cachedNativeNav);
      return;
    }

    let cancelled = false;
    fetch("/api/v2/navigation/finance", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((json) => {
        if (cancelled || !json) return;
        const flag = Boolean(json.nativeNav);
        cachedNativeNav = flag;
        setNativeNav(flag);
      })
      .catch(() => {
        // Default safely to false (`AC-UPG-004`)
      });

    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return nativeNav;
}

