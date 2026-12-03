import { NextRequest, NextResponse } from "next/server";
import { OWNER_ADMIN_EMAIL } from "@/lib/authConstants";
import { getCutoffWindowStatus, getWibClockInfo, parseCutoffSlot } from "@/lib/cutoffUtils";
import { normalizeToYMD, nowWIBTimestamp, todayWIB } from "@/lib/dateUtils";
import {
  getLastSokoConfirmSettingKey,
  runAutoConfirmSokoJob,
  upsertCutoffReportRow,
} from "@/lib/seatalkReportService";
import { getSetting } from "@/lib/settingsService";
import { appendRow, getSheetData, sortSheetByDateKey, updateRow } from "@/lib/sheets";
import { getAllHubs } from "@/lib/userMapping";
import { closingDataToRow, detectAnomalies } from "@/lib/utils";
import { ClosingData, CutoffSlot } from "@/types/closing";

const SHEET = "DATA_CLOSING";
const EXPECTED_API_KEY =
  process.env.AUTO_UPLOAD_API_KEY || "spx-soko-jtt08-secure-2026";

interface RawSpxClosingPayload {
  hub_name?: string;
  date?: string;
  cutoff?: CutoffSlot | "AUTO" | string;
  auto_confirm?: boolean;
  force?: boolean;
  progress?: Record<string, any> | null;
  headCounts?: Array<Record<string, any>> | null;
  expedite?: Record<string, any> | null;
  parcel?: Record<string, any> | null;
  backlog?: Record<string, any> | null;
  // Atau langsung pass ClosingData
  closingData?: Partial<ClosingData>;
  overwrite?: boolean;
}

function parseOptionalBoolean(
  raw: string | boolean | null | undefined
): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (raw === null || raw === undefined) return undefined;
  const norm = String(raw).trim().toLowerCase();
  if (norm === "1" || norm === "true" || norm === "yes") return true;
  if (norm === "0" || norm === "false" || norm === "no") return false;
  return undefined;
}

async function triggerSokoAutoConfirm(
  cutoff: CutoffSlot,
  forceConfirm: boolean
): Promise<Record<string, unknown>> {
  try {
    return await runAutoConfirmSokoJob({
      cutoff,
      force: forceConfirm,
    });
  } catch (confirmErr) {
    return {
      error:
        confirmErr instanceof Error
          ? confirmErr.message
          : "Gagal menjalankan auto-confirm SeaTalk",
    };
  }
}

function getHeadCount(
  list: Array<Record<string, any>> | null | undefined,
  contractType: string,
  field: string
): number {
  if (!list || !Array.isArray(list)) return 0;
  for (const item of list) {
    if (item.contract_type === contractType) {
      return Number(item[field]) || 0;
    }
  }
  return 0;
}

export async function POST(req: NextRequest) {
  // 1. Cek API Key
  const apiKey =
    req.headers.get("x-api-key") ||
    req.nextUrl.searchParams.get("api_key") ||
    "";

  if (!apiKey || apiKey !== EXPECTED_API_KEY) {
    return NextResponse.json(
      { error: "Unauthorized: Invalid or missing x-api-key header" },
      { status: 401 }
    );
  }

  try {
    const body = (await req.json()) as RawSpxClosingPayload & Partial<ClosingData>;

    const rawCutoffParam =
      req.nextUrl.searchParams.get("cutoff") ?? body.cutoff ?? "AUTO";
    const normCutoffParam = String(rawCutoffParam).trim().toUpperCase();
    const explicitCutoff: CutoffSlot | null =
      !normCutoffParam || normCutoffParam === "AUTO"
        ? null
        : parseCutoffSlot(normCutoffParam);

    const autoConfirmPref =
      parseOptionalBoolean(body.auto_confirm) ??
      parseOptionalBoolean(req.nextUrl.searchParams.get("auto_confirm"));
    const force =
      parseOptionalBoolean(body.force) ??
      parseOptionalBoolean(req.nextUrl.searchParams.get("force")) ??
      false;

    const allHubs = await getAllHubs().catch(() => [] as string[]);
    const rawHubName = (body.hub_name || body.nama_hub || "SOKO HUB").trim();
    const hubName =
      allHubs.find(
        (h) => h.toLowerCase().trim() === rawHubName.toLowerCase().trim()
      ) || rawHubName;
    const isSokoHub = hubName.toLowerCase().includes("soko");

    const targetDate = normalizeToYMD(body.date || body.tanggal || todayWIB());
    const overwrite = body.overwrite !== false; // default true

    let closing: ClosingData;

    // Jika caller sudah mengirim objek ClosingData lengkap
    if (body.closingData || (body.in_hub_transported !== undefined && body.fleet_delivered !== undefined)) {
      const src = body.closingData || body;
      closing = {
        tanggal: targetDate,
        nama_hub: hubName,
        in_hub_transported: Number(src.in_hub_transported) || 0,
        in_hub_received: Number(src.in_hub_received) || 0,
        in_hub_assigning: Number(src.in_hub_assigning) || 0,
        in_hub_assigned: Number(src.in_hub_assigned) || 0,
        fleet_delivering: Number(src.fleet_delivering) || 0,
        fleet_delivered: Number(src.fleet_delivered) || 0,
        fleet_oh_volume: Number(src.fleet_oh_volume) || 0,
        fleet_oh_total: Number(src.fleet_oh_total) || Number(src.fleet_oh_volume) || 0,
        dedicated_actual_2wh: Number(src.dedicated_actual_2wh) || 0,
        kurir_plus_actual_2wh: Number(src.kurir_plus_actual_2wh) || 0,
        dedicated_actual_4wh: Number(src.dedicated_actual_4wh) || 0,
        mitra_actual_2wh: Number(src.mitra_actual_2wh) || 0,
        mitra_actual_4wh: Number(src.mitra_actual_4wh) || 0,
        backlog_total: Number(src.backlog_total) || 0,
        total_expedite: Number(src.total_expedite) || 0,
        parcel_sweeper_total: Number(src.parcel_sweeper_total) || 0,
        parcel_sweeper_scanned_pct: Number(src.parcel_sweeper_scanned_pct ?? 100),
      };
    } else {
      // Mapping dari payload raw SPX endpoints
      const progress: Record<string, any> = body.progress || {};
      const headCounts: Array<Record<string, any>> = body.headCounts || [];
      const expedite: Record<string, any> = body.expedite || {};
      const parcel: Record<string, any> = body.parcel || {};
      const backlog: Record<string, any> = body.backlog || {};

      const ohVolume = Number(progress.lm_hub_onhold_in_system_inbound_lt_hub_cot_order_qty_td) || 0;
      const ohTotal =
        Number(progress.lm_hub_total_return_to_hub_inbound_lt_hub_cot_order_qty_eod) ||
        Number(progress.lm_hub_total_onhold_order_qty_eod) ||
        Number(progress.lm_hub_total_onhold_order_qty_td) ||
        Number(progress.lm_hub_onhold_order_qty_eod) ||
        ohVolume;

      // Parcel Sweeper scanned rate
      let sweeperPct = 100;
      if (parcel.expected_scanned_rate !== undefined && parcel.expected_scanned_rate !== null) {
        sweeperPct = Number(parcel.expected_scanned_rate);
      } else if (parcel.expected_scanned_rate_str) {
        const parsed = parseFloat(String(parcel.expected_scanned_rate_str).replace("%", ""));
        if (!isNaN(parsed)) sweeperPct = parsed;
      }

      // Backlog
      const backlogTotal =
        Number(backlog.lm_hub_backlog_gte_1d_order_qty_td) ||
        Number(backlog.total_backlog) ||
        0;

      // Expedite
      const totalExpedite = Number(expedite.all_expedite_total_order_qty_td) || 0;

      closing = {
        tanggal: targetDate,
        nama_hub: hubName,
        in_hub_transported: Number(progress.lm_hub_transported_to_buyer_in_system_inbound_lt_hub_cot_order_qty_td) || 0,
        in_hub_received: Number(progress.lm_hub_received_to_buyer_in_system_inbound_lt_hub_cot_order_qty_td) || 0,
        in_hub_assigning: Number(progress.lm_hub_assigning_to_fleet_in_system_inbound_lt_hub_cot_order_qty_td) || 0,
        in_hub_assigned: Number(progress.lm_hub_assigned_in_system_inbound_lt_hub_cot_order_qty_td) || 0,
        fleet_delivering: Number(progress.lm_hub_delivering_in_system_inbound_lt_hub_cot_order_qty_td) || 0,
        fleet_delivered: Number(progress.lm_hub_delivered_order_qty_eod) || 0,
        fleet_oh_volume: ohVolume,
        fleet_oh_total: Math.max(ohTotal, ohVolume),
        dedicated_actual_2wh:
          getHeadCount(headCounts, "Dedicated", "lm_hub_fleet_actual_2_wheelers_driver_qty_eod") ||
          getHeadCount(headCounts, "Dedicated", "lm_hub_fleet_schedule_2_wheelers_driver_qty_eod"),
        kurir_plus_actual_2wh:
          getHeadCount(headCounts, "Kurir Plus", "lm_hub_fleet_actual_2_wheelers_driver_qty_eod") ||
          getHeadCount(headCounts, "Kurir Plus", "lm_hub_fleet_schedule_2_wheelers_driver_qty_eod"),
        dedicated_actual_4wh:
          getHeadCount(headCounts, "Dedicated", "lm_hub_fleet_actual_4_wheelers_driver_qty_eod") ||
          getHeadCount(headCounts, "Dedicated", "lm_hub_fleet_schedule_4_wheelers_driver_qty_eod"),
        mitra_actual_2wh:
          getHeadCount(headCounts, "Mitra", "lm_hub_fleet_actual_2_wheelers_driver_qty_eod") ||
          getHeadCount(headCounts, "Mitra", "lm_hub_fleet_schedule_2_wheelers_driver_qty_eod"),
        mitra_actual_4wh:
          getHeadCount(headCounts, "Mitra", "lm_hub_fleet_actual_4_wheelers_driver_qty_eod") ||
          getHeadCount(headCounts, "Mitra", "lm_hub_fleet_schedule_4_wheelers_driver_qty_eod"),
        backlog_total: backlogTotal,
        total_expedite: totalExpedite,
        parcel_sweeper_total: Number(parcel.total) || 0,
        parcel_sweeper_scanned_pct: Math.min(100, Math.max(0, sweeperPct)),
      };
    }

    // Pastikan oh_total tidak lebih kecil dari oh_volume
    if ((closing.fleet_oh_total ?? 0) < (closing.fleet_oh_volume ?? 0)) {
      closing.fleet_oh_total = closing.fleet_oh_volume;
    }

    const submittedBy = OWNER_ADMIN_EMAIL;
    const { todayYmd, elapsedSec } = getWibClockInfo();

    // Branch A: caller secara eksplisit menargetkan Cutoff 1 atau Cutoff 2
    if (explicitCutoff === "C1" || explicitCutoff === "C2") {
      if (!force) {
        const windowStatus = getCutoffWindowStatus(explicitCutoff, targetDate);
        if (!windowStatus.isOpen) {
          return NextResponse.json(
            {
              error:
                windowStatus.reason || "Waktu pengisian cutoff sedang terkunci.",
            },
            { status: 403 }
          );
        }
      }

      const anomalies = detectAnomalies(closing, undefined, explicitCutoff);
      if (anomalies.length > 0) {
        console.warn(
          `⚠️ ${explicitCutoff} auto-upload detected anomalies:`,
          anomalies
        );
      }

      const submittedAt = nowWIBTimestamp();
      const cutoffResult = await upsertCutoffReportRow({
        data: closing,
        cutoff: explicitCutoff,
        submittedBy,
        submittedAt,
      });
      closing.nama_hub = cutoffResult.hubName;

      let autoConfirmResult: Record<string, unknown> | null = null;
      const readyBySchedule =
        targetDate === todayYmd &&
        ((explicitCutoff === "C1" &&
          elapsedSec >= 8 * 3600 &&
          elapsedSec <= 10 * 3600) ||
          (explicitCutoff === "C2" &&
            elapsedSec >= 12 * 3600 &&
            elapsedSec <= 14 * 3600));

      if (isSokoHub && autoConfirmPref !== false && (autoConfirmPref === true || readyBySchedule)) {
        autoConfirmResult = await triggerSokoAutoConfirm(
          explicitCutoff,
          autoConfirmPref === true && force
        );
      }

      return NextResponse.json({
        success: true,
        message: `${explicitCutoff} data untuk ${closing.nama_hub} (${targetDate}) berhasil ${
          cutoffResult.overwritten ? "diperbarui (overwrite)" : "disimpan"
        }!`,
        overwritten: cutoffResult.overwritten,
        savedToClosing: false,
        cutoffSaved: {
          cutoff: explicitCutoff,
          overwritten: cutoffResult.overwritten,
          submittedAt: cutoffResult.submittedAt,
        },
        autoConfirm: autoConfirmResult,
        anomalies: anomalies.map((a) => a.reason),
        closing,
      });
    }

    // Branch B: Closing (C3) atau mode default "AUTO" (kompatibel penuh dengan script SPX Soko Hub yang ada)
    const anomalies = detectAnomalies(closing);
    if (anomalies.length > 0) {
      console.warn("⚠️ Closing auto-upload detected anomalies:", anomalies);
    }

    // Cek apakah row sudah ada di sheet DATA_CLOSING
    const sheetData = await getSheetData(SHEET, { skipCache: true });
    let existingRowIndex: number | null = null;
    let exactHubNameInSheet = closing.nama_hub;

    for (let i = 1; i < sheetData.length; i++) {
      const r = sheetData[i];
      if (!r) continue;
      if (
        normalizeToYMD(r[0]) === targetDate &&
        r[1]?.toLowerCase().trim() === hubName.toLowerCase().trim()
      ) {
        existingRowIndex = i + 1; // 1-indexed
        if (allHubs.length === 0 && r[1]?.trim()) {
          exactHubNameInSheet = r[1].trim();
        }
        break;
      }
    }

    closing.nama_hub = exactHubNameInSheet;
    const submittedAt = nowWIBTimestamp();
    const rowValues = closingDataToRow(closing, submittedAt, submittedBy);

    let isOverwritten = false;
    if (existingRowIndex && overwrite) {
      await updateRow(SHEET, existingRowIndex, rowValues);
      isOverwritten = true;
    } else {
      await appendRow(SHEET, rowValues);
    }
    await sortSheetByDateKey(SHEET, 0, normalizeToYMD);

    let cutoffSaved: {
      cutoff: "C1" | "C2";
      overwritten: boolean;
      submittedAt: string;
    } | null = null;
    let autoConfirmResult: Record<string, unknown> | null = null;

    if (explicitCutoff === null && targetDate === todayYmd) {
      let intradaySlot: "C1" | "C2" | null = null;

      if (elapsedSec >= 8 * 3600 && elapsedSec <= 10 * 3600) {
        intradaySlot = "C1";
      } else if (elapsedSec >= 12 * 3600 && elapsedSec <= 14 * 3600) {
        intradaySlot = "C2";
      }

      if (intradaySlot) {
        const lastConfirmed = await getSetting(
          getLastSokoConfirmSettingKey(intradaySlot),
          { skipCache: true }
        );
        if (lastConfirmed?.value !== targetDate) {
          const savedCutoff = await upsertCutoffReportRow({
            data: closing,
            cutoff: intradaySlot,
            submittedBy,
          });
          cutoffSaved = {
            cutoff: intradaySlot,
            overwritten: savedCutoff.overwritten,
            submittedAt: savedCutoff.submittedAt,
          };

          if (isSokoHub && autoConfirmPref !== false) {
            autoConfirmResult = await triggerSokoAutoConfirm(
              intradaySlot,
              autoConfirmPref === true && force
            );
          }
        }
      } else if (
        isSokoHub &&
        autoConfirmPref !== false &&
        (autoConfirmPref === true ||
          (elapsedSec >= 22 * 3600 + 50 * 60 && elapsedSec <= 23 * 3600 + 58 * 60))
      ) {
        // Setelah autofill Closing malam (22:50–23:58 WIB) selesai, langsung jalankan auto-confirm C3
        autoConfirmResult = await triggerSokoAutoConfirm(
          "C3",
          autoConfirmPref === true && force
        );
      }
    }

    return NextResponse.json({
      success: true,
      message: `Closing data untuk ${closing.nama_hub} (${targetDate}) berhasil ${
        isOverwritten ? "diperbarui (overwrite)" : "disimpan"
      }!`,
      overwritten: isOverwritten,
      savedToClosing: true,
      cutoffSaved,
      autoConfirm: autoConfirmResult,
      anomalies: anomalies.map((a) => a.reason),
      closing,
    });
  } catch (err) {
    console.error("❌ Error in Closing auto-upload:", err);
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : "Internal Server Error",
      },
      { status: 500 }
    );
  }
}
