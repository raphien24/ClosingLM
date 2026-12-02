import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { denyIfReadOnlyAdmin, resolveActiveHubForSession } from "@/lib/activeHub";
import {
  appendRow,
  batchGetSheetData,
  ensureSheet,
  getSheetData,
  sortSheetByDateKey,
  updateRow,
} from "@/lib/sheets";
import {
  closingDataToRow,
  cutoffDataToRow,
  DATA_CUTOFF_HEADER,
  DATA_CUTOFF_SHEET,
  detectAnomalies,
  rowToClosingData,
  rowToCutoffClosingData,
} from "@/lib/utils";
import { getCutoffWindowStatus, parseCutoffSlot } from "@/lib/cutoffUtils";
import { normalizeToYMD, nowWIBTimestamp, todayWIB } from "@/lib/dateUtils";
import { ClosingData, CutoffSlot } from "@/types/closing";

const SHEET = "DATA_CLOSING";

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const access = await resolveActiveHubForSession(session);
  if (!access)
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });

  const { searchParams } = new URL(req.url);
  const today = todayWIB();
  const targetDate = normalizeToYMD(searchParams.get("date") || today);
  const cutoff = parseCutoffSlot(searchParams.get("cutoff"), "C3");

  try {
    const batch = await batchGetSheetData([SHEET, DATA_CUTOFF_SHEET]);
    const closingRowsRaw = batch.get(SHEET) || [];
    const cutoffRowsRaw = batch.get(DATA_CUTOFF_SHEET) || [];
    const activeHubKey = access.activeHub.toLowerCase().trim();

    const hubClosingRows = closingRowsRaw
      .slice(1)
      .filter((r) => r && r[1]?.toLowerCase().trim() === activeHubKey)
      .map(rowToClosingData)
      .sort((a, b) => b.tanggal.localeCompare(a.tanggal));

    const hubCutoffRows = cutoffRowsRaw
      .slice(1)
      .filter((r) => r && r[2]?.toLowerCase().trim() === activeHubKey)
      .map(rowToCutoffClosingData);

    const findCutoffRow = (date: string, slot: "C1" | "C2") =>
      hubCutoffRows.find((r) => r.tanggal === date && r.cutoff_slot === slot) || null;

    const current =
      cutoff === "C3"
        ? hubClosingRows.find((r) => r.tanggal === targetDate) || null
        : findCutoffRow(targetDate, cutoff);

    // Pembanding: untuk Cutoff 2 preferensi vs Cutoff 1 hari yang sama; selain itu vs Closing sebelumnya
    const previous =
      cutoff === "C2"
        ? findCutoffRow(targetDate, "C1") ||
          hubClosingRows.find((r) => r.tanggal < targetDate) ||
          null
        : hubClosingRows.find((r) => r.tanggal < targetDate) || null;

    const todayStatus = {
      C1: Boolean(findCutoffRow(today, "C1")?.submitted_at),
      C2: Boolean(findCutoffRow(today, "C2")?.submitted_at),
      C3: Boolean(hubClosingRows.find((r) => r.tanggal === today)?.submitted_at),
    };

    return NextResponse.json({
      success: true,
      cutoff,
      current,
      previous,
      todayStatus,
      recentHistory: hubClosingRows.slice(0, 7),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Gagal memuat riwayat" },
      { status: 500 }
    );
  }
}

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const access = await resolveActiveHubForSession(session);
  if (!access)
    return NextResponse.json({ error: "Akses ditolak" }, { status: 403 });
  const readOnlyErr = denyIfReadOnlyAdmin(access, "menginput atau mengubah data Closing");
  if (readOnlyErr) {
    return NextResponse.json({ error: readOnlyErr }, { status: 403 });
  }

  let body: { data: ClosingData; cutoff?: CutoffSlot; overwrite?: boolean };
  try { body = await req.json(); }
  catch { return NextResponse.json({ error: "Invalid body" }, { status: 400 }); }

  const { data, overwrite = false } = body;
  const cutoff = parseCutoffSlot(body.cutoff ?? data?.cutoff_slot, "C3");

  if (!data?.tanggal || !data?.nama_hub)
    return NextResponse.json({ error: "tanggal dan nama_hub wajib diisi" }, { status: 400 });

  const normalizedDate = normalizeToYMD(data.tanggal);
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(normalizedDate)
    ? new Date(`${normalizedDate}T00:00:00Z`)
    : null;
  if (!parsedDate || isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== normalizedDate) {
    return NextResponse.json(
      { error: `Format tanggal closing tidak valid (${data.tanggal}).` },
      { status: 400 }
    );
  }
  const today = todayWIB();
  if (normalizedDate > today) {
    return NextResponse.json(
      { error: `Tanggal closing (${normalizedDate}) tidak boleh melebihi hari ini (${today}).` },
      { status: 400 }
    );
  }
  data.tanggal = normalizedDate;

  // Strict lock untuk Cutoff 1 & Cutoff 2; Cutoff 3 boleh diisi kapan saja sesuai tanggal input
  const windowStatus = getCutoffWindowStatus(cutoff, normalizedDate, new Date());
  if (!windowStatus.isOpen) {
    return NextResponse.json(
      { error: windowStatus.reason || "Waktu pengisian cutoff sedang terkunci." },
      { status: 403 }
    );
  }

  const anomalies = detectAnomalies(data, undefined, cutoff);
  if (anomalies.length > 0) {
    return NextResponse.json(
      { error: `Data belum lengkap/valid: ${anomalies[0].reason}` },
      { status: 400 }
    );
  }

  // Otorisasi tulis hub — Admin non-Owner hanya boleh menulis ke Hub miliknya (writableHubs)
  const matchedWritableHub = access.writableHubs.find(
    (h) => h.toLowerCase().trim() === data.nama_hub.toLowerCase().trim()
  );
  if (!matchedWritableHub)
    return NextResponse.json(
      {
        error: `Tidak bisa isi data hub "${data.nama_hub}". Anda hanya dapat input di Hub milik Anda (${access.writableHubs.length > 0 ? access.writableHubs.join(", ") : "tidak ada"}).`,
      },
      { status: 403 }
    );
  data.nama_hub = matchedWritableHub;

  try {
    const submittedAt = nowWIBTimestamp();
    const submittedBy = session.user?.email || "unknown";

    if (cutoff === "C1" || cutoff === "C2") {
      await ensureSheet(DATA_CUTOFF_SHEET, DATA_CUTOFF_HEADER);
      const sheetData = await getSheetData(DATA_CUTOFF_SHEET, { skipCache: true });
      const existing: number[] = [];
      for (let i = 1; i < sheetData.length; i++) {
        const r = sheetData[i];
        if (!r) continue;
        if (
          normalizeToYMD(r[0]) === normalizedDate &&
          r[1]?.toUpperCase().trim() === cutoff &&
          r[2]?.toLowerCase().trim() === data.nama_hub.toLowerCase().trim()
        ) {
          existing.push(i + 1);
        }
      }

      if (existing.length > 0 && !overwrite) {
        return NextResponse.json(
          {
            duplicate: true,
            rowIndex: existing[0],
            message: `Data ${cutoff === "C1" ? "Cutoff 1" : "Cutoff 2"} ${data.nama_hub} tanggal ${normalizedDate} sudah ada. Timpa?`,
          },
          { status: 409 }
        );
      }

      const rowValues = cutoffDataToRow(data, cutoff, submittedAt, submittedBy);
      if (existing.length > 0 && overwrite) {
        await updateRow(DATA_CUTOFF_SHEET, existing[0], rowValues);
      } else {
        await appendRow(DATA_CUTOFF_SHEET, rowValues);
      }
      await sortSheetByDateKey(DATA_CUTOFF_SHEET, 0, normalizeToYMD);

      return NextResponse.json({
        success: true,
        cutoff,
        message: `Data ${cutoff === "C1" ? "Cutoff 1" : "Cutoff 2"} ${data.nama_hub} berhasil disimpan!`,
        overwritten: existing.length > 0 && overwrite,
      });
    }

    const sheetData = await getSheetData(SHEET, { skipCache: true });
    const existing: number[] = [];
    for (let i = 1; i < sheetData.length; i++) {
      const r = sheetData[i];
      if (!r) continue;
      if (
        normalizeToYMD(r[0]) === normalizedDate &&
        r[1]?.toLowerCase().trim() === data.nama_hub.toLowerCase().trim()
      ) {
        existing.push(i + 1); // 1-indexed
      }
    }

    if (existing.length > 0 && !overwrite) {
      return NextResponse.json(
        { duplicate: true, rowIndex: existing[0],
          message: `Data ${data.nama_hub} tanggal ${normalizedDate} sudah ada. Timpa?` },
        { status: 409 }
      );
    }

    const rowValues = closingDataToRow(data, submittedAt, submittedBy);

    if (existing.length > 0 && overwrite) {
      await updateRow(SHEET, existing[0], rowValues);
    } else {
      await appendRow(SHEET, rowValues);
    }
    await sortSheetByDateKey(SHEET, 0, normalizeToYMD);

    return NextResponse.json({
      success: true,
      cutoff: "C3",
      message: `Data ${data.nama_hub} berhasil disimpan!`,
      overwritten: existing.length > 0 && overwrite,
    });
  } catch (err) {
    console.error("Error saving:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Gagal menyimpan" },
      { status: 500 }
    );
  }
}
