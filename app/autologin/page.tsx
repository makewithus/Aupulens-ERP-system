"use client";

import { useEffect, useRef, Suspense } from "react";
import { useRouter } from "next/navigation";
import { signIn } from "next-auth/react";
import { useTenantStore } from "@/store/useTenantStore";
import { useAuthStore } from "@/store/authStore";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";

function AutoLoginContent() {
  const router = useRouter();
  const { tenantId } = useTenantStore();
  const { checkSession } = useAuthStore();
  const autologinAttempted = useRef(false);
  // C-24: the token arrives in the URL fragment. Read it once (the effect reruns while the tenant loads)
  // and remove it from the address bar and history straight away.
  const credentials = useRef<{ autologin: string | null; email: string | null } | null>(null);

  useEffect(() => {
    if (!credentials.current) {
      const fragment = new URLSearchParams(window.location.hash.slice(1));
      credentials.current = { autologin: fragment.get("autologin"), email: fragment.get("email") };
      if (window.location.hash) {
        window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
      }
    }
    const { autologin, email } = credentials.current;

    if (!autologin || !email) {
      router.push("/auth");
      return;
    }

    if (!tenantId) {
      return; // Wait for TenantInitializer to populate tenantId
    }

    if (autologinAttempted.current) {
      return;
    }
    autologinAttempted.current = true;

    const performAutoLogin = async () => {
      try {
        const result = await signIn("credentials", {
            email: email,
            password: autologin,
            tenantId: tenantId || "default",
            portal: "/auth/admin", // Portal check needs this to succeed
            redirect: false,
          });

          if (result?.error) {
            toast.error("Auto-login failed. Please sign in manually.");
            router.push("/auth");
          } else if (result?.ok) {
            toast.success("Welcome to your workspace! Logging you in...");
            if (typeof window !== "undefined") {
              sessionStorage.setItem("session_active", "true");
            }
            await checkSession(true);
            const role = useAuthStore.getState().user?.role;
            const getRoleDashboard = (r: string | undefined) => {
              switch (r) {
                case "admin": return "/admin/dashboard";
                case "master-admin": return "/master-admin";
                case "finance": return "/finance/summary";
                case "sales": return "/sales/dashboard";
                case "crm": return "/crm/dashboard";
                case "inventory": return "/inventory/dashboard";
                case "manufacturing": return "/manufacturing/dashboard";
                case "hr": return "/hr/dashboard";
                default: return "/admin/dashboard";
              }
            };
            router.push(getRoleDashboard(role));
            router.refresh();
          }
        } catch {
          toast.error("Auto-login failed. Please sign in manually.");
          router.push("/auth");
        }
      };

      performAutoLogin();
  }, [tenantId, router, checkSession]);

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-background py-10 space-y-4">
      <Loader2 className="h-10 w-10 animate-spin text-primary" />
      <p className="text-sm font-semibold text-foreground">
        Preparing your organization workspace...
      </p>
      <p className="text-xs text-muted-foreground">
        Logging you in automatically, please do not close this window.
      </p>
    </div>
  );
}

export default function AutoLoginPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    }>
      <AutoLoginContent />
    </Suspense>
  );
}
