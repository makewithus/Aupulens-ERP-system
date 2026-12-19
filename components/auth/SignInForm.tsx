"use client";

import Link from "next/link";
import { useState, useEffect, Suspense, useMemo, useRef } from "react";
import { signIn, getProviders, getSession } from "next-auth/react";

type OAuthProvider = NonNullable<Awaited<ReturnType<typeof getProviders>>>[string];
import { useRouter, useSearchParams } from "next/navigation";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import {
  Loader2,
  Eye,
  EyeOff,
  ArrowRight,
} from "lucide-react";

import { toast } from "sonner";

import { useTenantStore } from "@/store/useTenantStore";
import { safeCallbackUrl } from "@/lib/auth/safeCallbackUrl";
import { Preloader } from "@/components/ui/Preloader";
import { getDefaultDashboardForRole, warmupWorkspace } from "@/lib/boot/warmupWorkspace";
import { resolvePostSignInTarget } from "@/lib/navigation/legacyRedirects";

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  Configuration: "Invalid email, password, or organization domain.",
  CredentialsSignin: "Invalid email or password.",
  AccessDenied: "Access denied. You do not have permission to log in here.",
  Verification: "Verification failed. The link may have expired or already been used.",
  OAuthSignin: "The authentication provider could not be started.",
  OAuthCallback: "The authentication provider returned an error.",
  OAuthCreateAccount: "Could not create your account through the third-party provider.",
  EmailSignin: "The verification email could not be sent.",
  SessionRequired: "Please sign in to access this page.",
  SessionExpired: "Your session has expired. Please sign in again.",
  Default: "Invalid email, password, or organization domain.",
};

function resolveAuthErrorMessage(code: string): string {
  return AUTH_ERROR_MESSAGES[code] || (code === "Configuration" ? AUTH_ERROR_MESSAGES.Default : code);
}

export function SignInForm() {
  return (
    <Suspense fallback={
      <div className="flex items-center justify-center py-6">
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground/60" />
      </div>
    }>
      <SignInFormContent />
    </Suspense>
  );
}

function SignInFormContent() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const authError = searchParams.get("error");
  const isSessionExpired = authError === "SessionExpired";

  const { tenantId } = useTenantStore();

  const [isLoading, setIsLoading] = useState(false);
  const [isBooting, setIsBooting] = useState(false);
  const [bootProgress, setBootProgress] = useState(0);
  const [warmupPromise, setWarmupPromise] = useState<Promise<void> | null>(null);
  const bootTargetRef = useRef<string | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  // CMP-06: shown once the server answers mfa_required.
  const [mfaStep, setMfaStep] = useState(false);
  const [totpCode, setTotpCode] = useState("");
  const handledAuthErrorRef = useRef<string | null>(null);

  const [formData, setFormData] = useState({
    email: "",
    password: "",
  });

  const [oauthProviders, setOauthProviders] = useState<OAuthProvider[]>([]);

  // callbackUrl support (Part 1.2): a user who arrives from /accept-invite (or
  // any protected page) should land back where they came from after signing in,
  // not on their default dashboard. Validation (same-origin only, open-redirect
  // safe) lives in lib/auth/safeCallbackUrl so it's unit-tested. Returns null
  // when there's no safe callback, leaving the normal role-dashboard flow.
  const getSafeCallbackUrl = (): string | null => safeCallbackUrl(searchParams.get("callbackUrl"));

  const passwordInputName = useMemo(
    () => isSessionExpired ? "reauth-secret" : "password",
    [isSessionExpired],
  );
  const emailInputId = isSessionExpired ? "reauth-identifier" : "email";
  const emailInputName = isSessionExpired ? "reauth-identifier" : "email";
  const passwordInputId = isSessionExpired ? "reauth-secret" : "password";

  useEffect(() => {
    // Only shows buttons for providers actually configured server-side
    // (auth.ts only registers Google/Microsoft when their env vars are
    // set) — asking NextAuth's own /api/auth/providers endpoint rather
    // than guessing client-side avoids a button that fails on click.
    getProviders().then((providers) => {
      if (!providers) return;
      setOauthProviders(Object.values(providers).filter((p) => p.type === "oidc" || p.type === "oauth"));
    });
  }, []);

  const [oauthLoading, setOauthLoading] = useState<string | null>(null);

  const handleOAuthSignIn = async (providerId: string) => {
    setOauthLoading(providerId);
    try {
      // Honour a safe callbackUrl (e.g. from /accept-invite); otherwise "/".
      await signIn(providerId, { callbackUrl: getSafeCallbackUrl() ?? "/" });
    } catch {
      toast.error("Could not start sign-in. Please try again.");
      setOauthLoading(null);
    }
  };

  useEffect(() => {
    // Pre-filled by the workspace switcher (components/dashboard/WorkspaceSwitcher.tsx)
    // when jumping to a different org's login page — saves re-typing, still
    // requires the real password for that workspace.
    const emailParam = searchParams.get("email");
    if (emailParam) {
      setFormData((prev) => ({ ...prev, email: emailParam }));
    }
  }, [searchParams]);

  useEffect(() => {
    const errorParam = authError;

    if (errorParam && handledAuthErrorRef.current !== errorParam) {
      handledAuthErrorRef.current = errorParam;
      const message = AUTH_ERROR_MESSAGES[errorParam] || AUTH_ERROR_MESSAGES.Default;

      setError(message);
      toast.error(message);

      if (
        typeof window !== "undefined" &&
        (errorParam === "SessionExpired" || errorParam === "SessionRequired")
      ) {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete("error");
        window.history.replaceState({}, "", `${cleanUrl.pathname}${cleanUrl.search}${cleanUrl.hash}`);
      }
    }
  }, [authError]);

  useEffect(() => {
    if (!isSessionExpired) return;

    setFormData({ email: "", password: "" });
    setShowPassword(false);

    const clearExpiredSessionFields = () => {
      const emailInput = document.getElementById(emailInputId) as HTMLInputElement | null;
      const passwordInput = document.getElementById(passwordInputId) as HTMLInputElement | null;
      if (emailInput) emailInput.value = "";
      if (passwordInput) passwordInput.value = "";
    };

    clearExpiredSessionFields();
    const animationFrame = window.requestAnimationFrame(clearExpiredSessionFields);
    return () => window.cancelAnimationFrame(animationFrame);
  }, [emailInputId, isSessionExpired, passwordInputId]);

  const handleSubmit = async (
    e: React.FormEvent
  ) => {
    e.preventDefault();

    setIsLoading(true);
    setError("");

    try {
      const emailValue =
        formData.email ||
        (document.getElementById(emailInputId) as HTMLInputElement | null)?.value ||
        "";
      const passwordValue =
        formData.password ||
        (document.getElementById(passwordInputId) as HTMLInputElement | null)?.value ||
        "";

      const targetCallbackUrl = getSafeCallbackUrl() ?? "/";

      const result = await signIn(
        "credentials",
        {
          email: emailValue.trim(),
          password: passwordValue,
          tenantId:
            tenantId || "default",
          portal:
            window.location.pathname,
          ...(mfaStep && totpCode.trim() ? { totpCode: totpCode.trim() } : {}),
          callbackUrl: targetCallbackUrl,
          redirect: false,
        }
      );

      if (result?.code === "mfa_required") {
        setMfaStep(true);
        setError("Enter the code from your authenticator app.");
      } else if (result?.error && (!result?.ok || result.error !== "SessionRequired")) {
        const errorMessage =
          result.error === "CredentialsSignin" || result.error === "Configuration"
            ? AUTH_ERROR_MESSAGES.Default
            : resolveAuthErrorMessage(result.error);

        setError(errorMessage);
        toast.error(errorMessage);
      } else if (result?.ok) {
        if (typeof window !== "undefined") {
          sessionStorage.setItem("session_active", "true");
          sessionStorage.setItem("aupulens_booted", "true");
        }
        const safeCallback = getSafeCallbackUrl();
        bootTargetRef.current = safeCallback ?? "/admin/dashboard";
        setBootProgress(5);
        const warmup = (async () => {
          try {
            const freshSession = await getSession();
            const role = freshSession?.user?.role;
            let resolvedTarget = safeCallback ?? getDefaultDashboardForRole(role);
            if (!safeCallback && String(role || "").toLowerCase() === "finance") {
              try {
                const navRes = await fetch("/api/v2/navigation/finance");
                if (navRes.ok) {
                  const navJson = await navRes.json().catch(() => null);
                  resolvedTarget = resolvePostSignInTarget(resolvedTarget, role, Boolean(navJson?.nativeNav));
                }
              } catch {
                // Keep default landing on network failure
              }
            }
            bootTargetRef.current = resolvedTarget;
            void router.refresh();
            await warmupWorkspace({
              role,
              router,
              callbackUrl: resolvedTarget,
              onProgress: (pct) => setBootProgress(pct),
            });
          } catch {
            // Best-effort warmup only; navigation still proceeds cleanly.
          }
        })();
        setWarmupPromise(warmup);
        setIsBooting(true);
      }
    } catch {
      setError(
        "Something went wrong. Please try again."
      );

      toast.error(
        "Something went wrong. Please try again."
      );
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <>
      {isBooting && (
        <Preloader
          speedMs={40}
          progress={bootProgress}
          waitForReady={warmupPromise}
          onComplete={() => {
            if (typeof window !== "undefined") {
              sessionStorage.setItem("aupulens_booted", "true");
            }
            const safeCallback = getSafeCallbackUrl();
            router.replace(bootTargetRef.current ?? safeCallback ?? "/");
          }}
        />
      )}
      <form
        onSubmit={handleSubmit}
      className="space-y-6"
      autoComplete={isSessionExpired ? "off" : "on"}
      data-form-kind={isSessionExpired ? "expired-session-reauth" : "signin"}
    >
      {isSessionExpired && (
        <div className="fixed -left-[10000px] top-auto h-px w-px overflow-hidden opacity-0" aria-hidden="true">
          <input tabIndex={-1} type="text" name="email" autoComplete="username" />
          <input tabIndex={-1} type="password" name="password" autoComplete="current-password" />
        </div>
      )}

      {error && (
        <div className="text-xs text-destructive bg-destructive/10 p-3 font-mono">
          {error}
        </div>
      )}

      <div className="space-y-1">
        <Label
          htmlFor={emailInputId}
          className="font-mono text-[11px] text-muted-foreground/60"
        >
          Email Address
        </Label>

        <Input
          id={emailInputId}
          name={emailInputName}
          type={isSessionExpired ? "text" : "email"}
          inputMode="email"
          autoComplete={isSessionExpired ? "off" : "username"}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          placeholder={isSessionExpired ? "Enter your email" : "admin@aupulens.com"}
          value={formData.email}
          onChange={(e) =>
            setFormData({
              ...formData,
              email: e.target.value,
            })
          }
          required
          disabled={isLoading}
          className="h-10 px-0 bg-transparent rounded-none border-0 border-b border-border focus-visible:ring-0 focus-visible:border-foreground transition-colors placeholder:text-muted-foreground/30 shadow-none"
        />
      </div>

      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <Label
            htmlFor={passwordInputId}
            className="font-mono text-[11px] text-muted-foreground/60"
          >
            Password
          </Label>
          <Link
            href="/auth/forgot-password"
            className="text-xs font-mono text-muted-foreground/60 hover:text-foreground transition-colors"
          >
            Forgot password?
          </Link>
        </div>

        <div className="relative">
          <Input
            id={passwordInputId}
            name={passwordInputName}
            type={
              showPassword
                ? "text"
                : "password"
            }
            autoComplete={isSessionExpired ? "off" : "current-password"}
            placeholder="••••••••"
            value={formData.password}
            onChange={(e) =>
              setFormData({
                ...formData,
                password:
                  e.target.value,
              })
            }
            required
            disabled={isLoading}
            className="h-10 pl-0 pr-10 bg-transparent rounded-none border-0 border-b border-border focus-visible:ring-0 focus-visible:border-foreground transition-colors placeholder:text-muted-foreground/30 w-full shadow-none"
          />

          <button
            type="button"
            onClick={() =>
              setShowPassword(
                !showPassword
              )
            }
            className="absolute right-0 bottom-2 text-muted-foreground hover:text-foreground transition-colors"
          >
            {showPassword ? (
              <EyeOff className="h-4 w-4" />
            ) : (
              <Eye className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>

      {mfaStep && (
        <div className="space-y-1">
          <Label htmlFor="totpCode" className="font-mono text-[11px] text-muted-foreground/60">
            Authenticator or backup code
          </Label>
          <Input
            id="totpCode"
            name="totpCode"
            inputMode="numeric"
            autoComplete="one-time-code"
            value={totpCode}
            onChange={(e) => setTotpCode(e.target.value)}
            required
            disabled={isLoading}
            className="h-10 pl-0 bg-transparent rounded-none border-0 border-b border-border focus-visible:ring-0 focus-visible:border-foreground transition-colors w-full shadow-none"
          />
        </div>
      )}

      <div className="flex items-center justify-between pt-6">
        <Link
          href="/onboarding/signup"
          className="text-sm text-muted-foreground transition-colors hover:text-foreground"
        >
          Create organization
        </Link>

        <button
          type="submit"
          disabled={isLoading}
          className="group inline-flex items-center gap-2 text-sm font-mono uppercase tracking-[0.2em] font-bold text-foreground transition-all duration-300 hover:text-foreground/80 disabled:opacity-50"
        >
          {isLoading ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Signing In...
            </>
          ) : (
            <>
              Sign In
              <ArrowRight className="h-4 w-4 transition-transform duration-300 group-hover:translate-x-1" />
            </>
          )}
        </button>
      </div>

      {oauthProviders.length > 0 && (
        <div className="space-y-3 pt-6 border-t border-border">
          <p className="text-[11px] font-mono uppercase tracking-wider text-muted-foreground/60">
            Or continue with
          </p>
          {oauthProviders.map((provider) => (
            <button
              key={provider.id}
              type="button"
              onClick={() => handleOAuthSignIn(provider.id)}
              disabled={oauthLoading !== null}
              className="w-full h-10 flex items-center justify-center gap-2 text-sm border border-border hover:border-foreground/40 transition-colors disabled:opacity-50"
            >
              {oauthLoading === provider.id ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                `Continue with ${provider.name}`
              )}
            </button>
          ))}
        </div>
      )}
    </form>
    </>
  );
}
