import "./silence-logs-init";
import type { Metadata } from "next";
import { roboto, robotoMono } from "./fonts";
import "./globals.css";
import { ThemeProvider } from "@/components/providers/ThemeProvider";
import { SessionProvider } from "next-auth/react";
import ToastRoot from "@/components/providers/ToastRoot";
import TenantInitializer from "@/components/providers/TenantInitializer";
import TenantWrapper from "@/components/providers/TenantWrapper";
import { ConfirmProvider } from "@/providers/confirm-provider";
import ConfirmRoot from "@/components/providers/ConfirmRoot";
import { SessionTimeout } from "@/components/providers/SessionTimeout";
import { auth } from "@/auth";

export const metadata: Metadata = {
  title: "Aupulens ERP - Enterprise Resource Planning",
  description: "Professional ERP system for managing business operations",
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // Seed the client SessionProvider with the server session so useSession() is
  // authoritative on the FIRST render — no "loading" flash of the dashboard
  // before the auth state is known, and no bounce-to-login glitch.
  const session = await auth();

  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        {/* Sets the theme class synchronously before first paint/hydration —
            avoids the flash-of-wrong-theme and the ThemeProvider mount-effect
            delay that made theme switches look laggy. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){var r=document.documentElement,st={};try{var s=localStorage.getItem('theme-storage');st=(s&&JSON.parse(s).state)||{};}catch(e){}r.classList.add(st.theme==='light'?'light':'dark');r.dataset.dark=['midnight','long','dusk'].indexOf(st.darkMode)>-1?st.darkMode:'midnight';r.dataset.accent=['ink','blue','teal','purple'].indexOf(st.accent)>-1?st.accent:'ink';})();`,
          }}
        />
      </head>
      <body className={`${roboto.variable} ${robotoMono.variable} font-mono antialiased`}>
        <SessionProvider session={session} refetchOnWindowFocus={false}>
          <ThemeProvider>
            <ToastRoot>
              <ConfirmRoot>
                <SessionTimeout />
                <TenantInitializer />
                <TenantWrapper>{children}</TenantWrapper>
              </ConfirmRoot>
            </ToastRoot>
          </ThemeProvider>
        </SessionProvider>
      </body>
    </html>
  );
}
