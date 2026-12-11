import { NextResponse } from "next/server";
import { PartyError } from "./partyService";
import { GspValidationError } from "@/lib/country-packs/gsp";
import { kernelErrorResponse } from "@/lib/kernel/http";

export function mastersErrorResponse(err: unknown): NextResponse {
  if (err instanceof PartyError) {
    return NextResponse.json(
      { error: err.message, code: err.code, ...(err.details ? { details: err.details } : {}) },
      { status: err.status },
    );
  }
  if (err instanceof GspValidationError) {
    return NextResponse.json({ error: err.message, code: err.code }, { status: err.status });
  }
  return kernelErrorResponse(err);
}

