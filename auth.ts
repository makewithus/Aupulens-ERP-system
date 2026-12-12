import NextAuth, { DefaultSession } from "next-auth";
import CredentialsProvider from "next-auth/providers/credentials";
import GoogleProvider from "next-auth/providers/google";
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id";
import { headers } from "next/headers";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import connectDB from "@/lib/db";
import User from "@/models/auth/User";
import Organization from "@/models/admin/Organization";
import { ORGANIZATION_STATUS } from "@/lib/constants/statuses";
import { authConfig } from "./auth.config";
import { resolveOAuthSignIn } from "@/lib/auth/oauthSignIn";
import { consumeSignupToken } from "@/lib/auth/signupToken";
import {
  DEMO_TENANT_ID,
  DEMO_USER_EMAIL,
  DEMO_USER_PASSWORD,
  isDemoMode,
} from "@/lib/demo/config";

declare module "next-auth" {
  interface Session {
    user: {
      id: string;
      role: string;
      tenantId: string;
      permissions?: string[];
      sessionPolicyVersion?: string;
      sessionStale?: boolean;
    } & DefaultSession["user"];
  }
  interface User {
    role: string;
    tenantId: string;
    permissions?: string[];
    sessionPolicyVersion?: string;
    sessionStale?: boolean;
  }
}

declare module "@auth/core/jwt" {
  interface JWT {
    id?: string;
    role?: string;
    tenantId?: string;
    permissions?: string[];
    sessionPolicyVersion?: string;
    sessionStale?: boolean;
  }
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  ...authConfig,
  callbacks: {
    ...authConfig.callbacks,
    // OAuth-only (Credentials is handled by CredentialsProvider.authorize()
    // below — resolveOAuthSignIn() passes credentials through immediately).
    // Tenant is resolved from the request hostname, same parser middleware
    // uses (lib/tenant/resolution.ts), so there's no divergence between how
    // the two determine which workspace a login belongs to.
    async signIn({ user, account }) {
      return resolveOAuthSignIn(user, account, async () => {
        const h = await headers();
        return h.get("host") || "";
      });
    },
  },
  providers: [
    // Google/Microsoft are only registered when their credentials are
    // configured — an unconfigured provider would otherwise show a broken
    // "Sign in with Google" button that fails on click.
    ...(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET
      ? [
          GoogleProvider({
            clientId: process.env.GOOGLE_CLIENT_ID,
            clientSecret: process.env.GOOGLE_CLIENT_SECRET,
          }),
        ]
      : []),
    ...(process.env.MICROSOFT_CLIENT_ID && process.env.MICROSOFT_CLIENT_SECRET
      ? [
          MicrosoftEntraID({
            clientId: process.env.MICROSOFT_CLIENT_ID,
            clientSecret: process.env.MICROSOFT_CLIENT_SECRET,
            issuer: `https://login.microsoftonline.com/${process.env.MICROSOFT_TENANT_ID || "common"}/v2.0`,
          }),
        ]
      : []),
    CredentialsProvider({
      name: "Credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
        tenantId: { label: "Tenant ID", type: "text" },
        portal: { label: "Portal", type: "text" },
        demoEnter: { label: "Demo Enter", type: "text" },
      },
      async authorize(credentials) {
        try {
          const usingDemoEnter =
            isDemoMode() && credentials?.demoEnter === "true";

          if (
            !usingDemoEnter &&
            (!credentials?.email || !credentials?.password)
          ) {
            return null;
          }

          await connectDB();

          const requestedTenantId = usingDemoEnter
            ? DEMO_TENANT_ID
            : (credentials.tenantId as string) || "default-tenant";
          let expectedTenantId =
            requestedTenantId === "default"
              ? "default-tenant"
              : requestedTenantId;
          const email = (
            usingDemoEnter ? DEMO_USER_EMAIL : (credentials.email as string)
          ).toLowerCase();
          const portal = (credentials.portal as string) || "";

          let user = null;
          if (portal.includes("/auth/master")) {
            user = await User.findOne({ email, role: "master-admin" });
          } else {
            user = await User.findOne({ email, tenantId: expectedTenantId });
            if (!user && expectedTenantId === "default-tenant") {
              user = await User.findOne({ email });
              if (user) {
                expectedTenantId = user.tenantId;
              }
            }
          }

          if (!user) {
            return null;
          }

          // Security Check 1: Tenant Mismatch
          if (
            user.role !== "master-admin" &&
            user.tenantId !== expectedTenantId
          ) {
            throw new Error(
              "You do not have access to this organization workspace.",
            );
          }

          // Security Check 2: Organization Active Status
          if (user.tenantId !== "default") {
            const org = await Organization.findOne({
              subdomain: user.tenantId,
            });
            if (org && !org.isActive) {
              // Phase 11 Parts 0.3 and 1.6: this gate now also fires for
              // PAYMENT_HOLD and ARCHIVED (lib/platform/organizations/
              // statusTransition.ts) — the message must name the real
              // reason, never call an archived or payment-hold tenant
              // "suspended" when it isn't.
              const message =
                org.status === ORGANIZATION_STATUS.PAYMENT_HOLD
                  ? "This organization's workspace is on payment hold. Please contact support."
                  : org.status === ORGANIZATION_STATUS.ARCHIVED
                    ? "This organization's workspace has been archived. Please contact support to restore it."
                    : "This organization's workspace is suspended. Please contact support.";
              throw new Error(message);
            }
          }

          let isPasswordValid = false;
          const inputPassword = usingDemoEnter
            ? DEMO_USER_PASSWORD
            : (credentials.password as string);

          if (
            user.tempToken &&
            (await consumeSignupToken(user._id, user.tenantId, inputPassword))
          ) {
            isPasswordValid = true;
          } else {
            isPasswordValid = await bcrypt.compare(
              inputPassword,
              user.password,
            );
          }

          if (!isPasswordValid) {
            return null;
          }

          // Role vs Portal Security Check
          // Removed to allow unified login from onboarding and automatic routing via middleware.
          /* 
          if (
            user.role === "master-admin" &&
            !portal.includes("/auth/master")
          ) {
            throw new Error("Invalid credentials");
          }
          */

          if (user.status !== "active") {
            throw new Error("Your user account has been deactivated.");
          }

          return {
            id: String(user._id),
            name: user.name,
            email: user.email,
            role: user.role,
            tenantId: user.tenantId,
            // Spread into a plain string[] — user.permissions is a Mongoose
            // array (class instance) that structuredClone can't clone during
            // JWT encoding, which crashes login with DataCloneError.
            permissions: user.permissions ? [...user.permissions] : [],
          };
        } catch (error: any) {
          throw error;
        }
      },
    }),
  ],
});
