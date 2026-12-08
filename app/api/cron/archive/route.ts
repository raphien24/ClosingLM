import { NextRequest, NextResponse } from "next/server";
import { isAuthorizedCronOrOwner } from "@/lib/seatalkReportService";
import {
  DEFAULT_ARCHIVE_RETENTION_MONTHS,
  runAutoArchiveOldRows,
} from "@/lib/archiveService";

async function handle(req: NextRequest) {
  const authorized = await isAuthorizedCronOrOwner(req);
  if (!authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const dryRun = req.nextUrl.searchParams.get("dryRun") === "1";
  const force = req.nextUrl.searchParams.get("force") === "1";
  const monthsParam = Number(req.nextUrl.searchParams.get("months"));
  const months =
    Number.isFinite(monthsParam) && monthsParam >= 1
      ? Math.floor(monthsParam)
      : DEFAULT_ARCHIVE_RETENTION_MONTHS;

  try {
    const result = await runAutoArchiveOldRows({ months, dryRun, force });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    console.error("Cron archive error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Gagal menjalankan auto arsip" },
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
