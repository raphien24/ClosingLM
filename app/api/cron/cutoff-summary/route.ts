import { NextRequest, NextResponse } from "next/server";
import { parseCutoffSlot } from "@/lib/cutoffUtils";
import {
  isAuthorizedCronOrOwner,
  runCutoffSummaryJob,
} from "@/lib/seatalkReportService";

async function handle(req: NextRequest) {
  if (!(await isAuthorizedCronOrOwner(req))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const raw = req.nextUrl.searchParams.get("cutoff");
  const parsed = raw ? parseCutoffSlot(raw) : undefined;
  const cutoff = parsed === "C1" || parsed === "C2" ? parsed : undefined;
  if (raw && !cutoff) {
    return NextResponse.json(
      { error: "Parameter cutoff harus C1 atau C2" },
      { status: 400 }
    );
  }
  const force = req.nextUrl.searchParams.get("force") === "1";
  const dryRun = req.nextUrl.searchParams.get("dryRun") === "1";

  try {
    const result = await runCutoffSummaryJob({ cutoff, force, dryRun });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    console.error("Cron cutoff-summary error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Gagal menjalankan summary cutoff" },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return handle(req);
}

export async function POST(req: NextRequest) {
  return handle(req);
}
