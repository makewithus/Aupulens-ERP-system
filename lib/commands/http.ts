import { NextResponse } from "next/server";
import { CommandError } from "./errors";

export function commandErrorResponse(err: unknown): NextResponse {
  if (err instanceof CommandError) {
    return NextResponse.json(
      {
        success: false,
        error: err.message,
        code: err.code,
        ...(err.details ? { details: err.details } : {}),
      },
      { status: err.status },
    );
  }
  console.error("[v2/commands] Error:", err);
  return NextResponse.json({ success: false, error: "Internal server error" }, { status: 500 });
}

