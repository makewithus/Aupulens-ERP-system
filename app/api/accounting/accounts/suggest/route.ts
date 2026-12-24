import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { SUGGEST_ROLES, suggestAccountHandler } from "@/lib/accounting/suggestAccountHttp";

// The middleware keeps sales, inventory and manufacturing out of /api/finance, but their screens add accounts too.
export const POST = withApiRoute({ roles: SUGGEST_ROLES }, suggestAccountHandler);
