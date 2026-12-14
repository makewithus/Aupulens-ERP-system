import { NextResponse } from "next/server";

/**
 * AIN-05 / AC-UPG-006: Attaches standard RFC 8594 `Deprecation` and `Link` successor headers
 * on legacy `/api/finance/ai-operations/*` endpoints while keeping responses intact for callers.
 */
export function withAiOpsDeprecation(res: NextResponse, successorPath: string): NextResponse {
  res.headers.set("Deprecation", "true");
  res.headers.set("Link", `<${successorPath}>; rel="successor-version"`);
  return res;
}

