import { NextResponse } from "next/server";
import { PartyError } from "./partyService";
import { ItemMasterError } from "./itemService";
import { DimensionError } from "@/lib/org/dimensions";
import { GspValidationError } from "@/lib/country-packs/gsp";
import { kernelErrorResponse } from "@/lib/kernel/http";

export function mastersErrorResponse(err: unknown): NextResponse {
  if (err instanceof PartyError || err instanceof ItemMasterError || err instanceof DimensionError) {
    return NextResponse.json(
      { error: err.message, code: err.code, ...((err as any).details ? { details: (err as any).details } : {}) },
      { status: err.status },
    );
  }
  if (err instanceof GspValidationError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  }
  return kernelErrorResponse(err);
}

