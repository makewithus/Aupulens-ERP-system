// Both names mean the original shared workspace, and some AI reads merge them (quoteDraft, erpAssistant, tenantAi).
// Nobody may claim one as a new workspace. Checked by every creation path rather than on the Organization model:
// subdomain is required, so a model validator would also run whenever the existing default workspace is saved.
const RESERVED_SUBDOMAINS = ["default", "default-tenant"];

/** Pure, like lib/tenant/resolution.ts. Expects any casing or padding a request may send. */
export const isReservedSubdomain = (subdomain: string) => RESERVED_SUBDOMAINS.includes(subdomain.trim().toLowerCase());
