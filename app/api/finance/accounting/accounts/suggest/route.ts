import { withApiRoute } from "@/lib/platform/access/routeGuard";
import { SUGGEST_ROLES, suggestAccountHandler } from "@/lib/accounting/suggestAccountHttp";

export const POST = withApiRoute({ roles: SUGGEST_ROLES }, suggestAccountHandler);
