"use client";

import { useEffect, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { Preloader } from "@/components/ui/Preloader";
import { getDefaultDashboardForRole, warmupWorkspace } from "@/lib/boot/warmupWorkspace";
import { DemoIntro } from "@/components/demo/DemoIntro";
import { isDemoMode } from "@/lib/demo/config";

export default function Home() {
  const router = useRouter();
  const { data: session, status } = useSession();
  const demoMode = isDemoMode();
  const [alreadyBooted, setAlreadyBooted] = useState(false);
  const [targetUrl, setTargetUrl] = useState<string | null>(null);
  const [bootFinished, setBootFinished] = useState(false);
  const [bootProgress, setBootProgress] = useState(0);
  const [warmupPromise, setWarmupPromise] = useState<Promise<void> | null>(null);
  const redirectedRef = useRef(false);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const booted = sessionStorage.getItem("aupulens_booted") === "true";
      if (booted) {
        setAlreadyBooted(true);
        setBootFinished(true);
      }
    }
  }, []);

  useEffect(() => {
    if (demoMode) {
      if (status === "authenticated") {
        router.replace("/finance");
      }
      return;
    }

    if (status === "authenticated") {
      const role = session?.user?.role;
      const dest = getDefaultDashboardForRole(role);
      setTargetUrl(dest);
      setWarmupPromise(
        warmupWorkspace({
          role,
          router,
          callbackUrl: dest,
          onProgress: (pct) => setBootProgress(pct),
        })
      );
    } else if (status === "unauthenticated") {
      router.push("/auth");
    }
  }, [demoMode, status, session, router]);

  useEffect(() => {
    if (!demoMode && targetUrl && bootFinished && !redirectedRef.current) {
      redirectedRef.current = true;
      sessionStorage.setItem("aupulens_booted", "true");
      router.replace(targetUrl);
    }
  }, [demoMode, targetUrl, bootFinished, router]);

  if (demoMode && status !== "authenticated") {
    return <DemoIntro />;
  }

  if (alreadyBooted) {
    return (
      <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-[#0A0A0A]">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-[#6CADF5] border-t-transparent" />
      </div>
    );
  }

  return (
    <Preloader
      speedMs={40}
      progress={bootProgress}
      waitForReady={warmupPromise}
      onComplete={() => setBootFinished(true)}
    />
  );
}
