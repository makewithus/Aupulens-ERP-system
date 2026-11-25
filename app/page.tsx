"use client";

import { useEffect, useState, useRef } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";
import { Preloader } from "@/components/ui/Preloader";

export default function Home() {
  const router = useRouter();
  const { data: session, status } = useSession();
  const [alreadyBooted, setAlreadyBooted] = useState(false);
  const [targetUrl, setTargetUrl] = useState<string | null>(null);
  const [bootFinished, setBootFinished] = useState(false);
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
    if (status === "authenticated") {
      const role = session?.user?.role;
      let dest = "/auth";
      if (role === "master-admin") dest = "/master-admin";
      else if (role === "admin") dest = "/admin/dashboard";
      else if (role === "finance") dest = "/finance/summary";
      else if (role === "sales") dest = "/sales/dashboard";
      else if (role === "inventory") dest = "/inventory/dashboard";
      else if (role === "manufacturing") dest = "/manufacturing/dashboard";
      setTargetUrl(dest);
    } else if (status === "unauthenticated") {
      router.push("/auth");
    }
  }, [status, session, router]);

  useEffect(() => {
    if (targetUrl && bootFinished && !redirectedRef.current) {
      redirectedRef.current = true;
      sessionStorage.setItem("aupulens_booted", "true");
      router.replace(targetUrl);
    }
  }, [targetUrl, bootFinished, router]);

  if (alreadyBooted) {
    return (
      <div className="fixed inset-0 z-[99999] flex items-center justify-center bg-[#0A0A0A]">
        <div className="h-8 w-8 animate-spin rounded-full border-2 border-[#6CADF5] border-t-transparent" />
      </div>
    );
  }

  return (
    <Preloader
      speedMs={25}
      onComplete={() => setBootFinished(true)}
    />
  );
}
