import { NextRequest, NextResponse } from "next/server";
import { parseCutoffSlot } from "@/lib/cutoffUtils";
import {
  isAuthorizedCronOrOwner,
  runAutoConfirmSokoJob,
} from "@/lib/seatalkReportService";
import { CutoffSlot } from "@/types/closing";

async function handle(req: NextRequest) {
  const authorized = await isAuthorizedCronOrOwner(req);
  if (!authorized) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  let bodyCutoff: string | undefined;
  if (req.method === "POST") {
    try {
      const cloned = req.clone();
      const json = (await cloned.json()) as { cutoff?: string } | null;
      if (json && typeof json.cutoff === "string") {
        bodyCutoff = json.cutoff;
      }
    } catch {
      // Body kosong adalah hal normal untuk pemicu GAS/cron tanpa payload JSON
    }
  }

  const rawCutoff = req.nextUrl.searchParams.get("cutoff") ?? bodyCutoff;
  const cutoff: CutoffSlot | undefined =
    rawCutoff && rawCutoff.trim() ? parseCutoffSlot(rawCutoff) : undefined;
  const force = req.nextUrl.searchParams.get("force") === "1";
  const dryRun = req.nextUrl.searchParams.get("dryRun") === "1";

  try {
    const result = await runAutoConfirmSokoJob({
      ...(cutoff ? { cutoff } : {}),
      force,
      dryRun,
    });
    return NextResponse.json({ success: true, ...result });
  } catch (err) {
    console.error("Cron auto-confirm-soko error:", err);
    return NextResponse.json(
      {
        error:
          err instanceof Error
            ? err.message
            : "Gagal menjalankan Auto Confirm Soko Hub",
      },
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
