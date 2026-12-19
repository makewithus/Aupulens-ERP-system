import { NextResponse } from "next/server";
import { uploadRejection } from "@/lib/security/tenantSecurity";
import { draftFromUpload, evaluateOpening } from "@/lib/accounting/openingBalances";
import { parseTrialBalance } from "@/lib/accounting/openingMatcher";
import { yearEndError, yearEndSession } from "@/lib/accounting/yearEndHttp";

const MAX_UPLOAD = 5 * 1024 * 1024;

/**
 * COA-08 (§67.5): POST multipart { file, goLiveDate } maps an uploaded trial balance (xlsx/csv) into a grid with a
 * confidence and reason per row; POST JSON { goLiveDate, lines } (source manual) just evaluates the typed grid.
 */
export async function POST(req: Request) {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    if ((req.headers.get("content-type") ?? "").includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) return NextResponse.json({ error: "Attach the trial balance file.", code: "FILE_REQUIRED" }, { status: 400 });
      if (file.size > MAX_UPLOAD) return NextResponse.json({ error: "The file is larger than 5 MB.", code: "FILE_TOO_LARGE" }, { status: 413 });
      const bytes = Buffer.from(await file.arrayBuffer());
      const rejected = uploadRejection({ fileName: file.name, bytes, maxBytes: MAX_UPLOAD });
      if (rejected) return NextResponse.json(rejected.body, { status: rejected.status });
      const rows = await parseTrialBalance(bytes, file.name);
      return NextResponse.json(await draftFromUpload(s.tenantId, rows, String(form.get("goLiveDate") ?? "")));
    }
    const body = await req.json().catch(() => ({}));
    return NextResponse.json({ evaluation: await evaluateOpening(s.tenantId, body) });
  } catch (error) {
    return yearEndError(error);
  }
}

/** COA-08: grid edits (amounts, party breakdowns, the 1 April retained-earnings confirmation) → difference and issues. */
export async function PUT(req: Request) {
  const s = await yearEndSession();
  if (s instanceof NextResponse) return s;
  try {
    const body = await req.json().catch(() => ({}));
    return NextResponse.json({ evaluation: await evaluateOpening(s.tenantId, body) });
  } catch (error) {
    return yearEndError(error);
  }
}
