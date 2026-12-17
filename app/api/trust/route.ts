import { NextResponse } from "next/server";
import { withApiRoute } from "@/lib/platform/access/routeGuard";

/**
 * §69.5: Public Trust endpoint (static summary of hosting, subprocessors, retention, and security posture).
 * Strictly zero secrets, customer data, or internal host details.
 */
export const GET = withApiRoute({ public: true }, async () => {
  return NextResponse.json({
    trust: {
      product: "Aupulens ERP",
      primaryResidency: { IN: "India (Central/South/West India)", US: "US Framework (future)" },
      encryption: {
        inTransit: "TLS 1.2+",
        atRest: "AES-256-GCM field encryption & Atlas encryption with key-versioning",
      },
      auditTrail: {
        collection: "doc_audits",
        immutable: true,
        hashChained: "SHA-256 per-tenant sequence",
        defaultRetentionDays: { IN: 180, booksYearsIN: 8, US: 365 },
      },
      accessControls: [
        "Tenant isolation enforced per session query via AsyncLocalStorage plugin (CMP-01)",
        "Shared RBAC & module entitlement guard wrapper across protected APIs (CMP-02)",
        "Authenticator TOTP MFA + 10-attempt account lockout (CMP-03)",
        "Consent-gated break-glass support access with audit logging (CMP-16)",
        "DPDP access, correction, erasure & export workflow (CMP-17)",
      ],
      aiGovernance: [
        "Region-pinned model routing & zero training on tenant books (AIG-09)",
        "5-scope agent kill switches & human checkpoints for sensitive/first-time actions (AIG-04/06)",
        "Untrusted document content isolation & tool allowlist checks (AIG-08)",
      ],
      subprocessors: [
        { name: "MongoDB Atlas", purpose: "Encrypted multi-tenant datastore", region: "India / Customer Region" },
        { name: "Microsoft Azure OpenAI", purpose: "In-region LLM inference (no training)", region: "India (IN tenants)" },
        { name: "Vercel", purpose: "Edge & application runtime", region: "Edge / Primary Region" },
      ],
      securityContact: "security@aupulens.com",
    },
  });
});

