/** Generic webhook: no canonical meaning (a custom mapping is a later, reviewed change). Pure (AC-INT-01b). */
import type { CanonicalEvent } from "@/lib/connect/canonical";
import type { NormCtx, ProviderObject } from "@/lib/connect/sdk";

export function normalize(_obj: ProviderObject, _ctx: NormCtx): CanonicalEvent[] {
  return [];
}
