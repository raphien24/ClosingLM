import {
  appendRows,
  ensureSheet,
  getRawSheetValuesBatch,
  invalidateSheetCache,
  listSheets,
  rewriteSheetRows,
} from "./sheets";
import { normalizeToYMD, nowWIBTimestamp, todayWIB } from "./dateUtils";
import { normalizeDateKey } from "./productivityService";
import { getSetting, setSetting } from "./settingsService";
import { DATA_CUTOFF_SHEET } from "./utils";

export const DEFAULT_ARCHIVE_RETENTION_MONTHS = 2;
export const LAST_AUTO_ARCHIVE_DATE_KEY = "last_auto_archive_date";
export const LAST_AUTO_ARCHIVE_SUMMARY_KEY = "last_auto_archive_summary";

const DATA_CLOSING_SHEET = "DATA_CLOSING";
const LEAVE_SHEET = "CUTI_LOG";
const ARCHIVE_PREFIX = "ARCHIVE_";

export interface SheetArchiveDetail {
  sheetName: string;
  archiveSheet: string;
  archivedCount: number;
  keptCount: number;
}

export interface AutoArchiveResult {
  skipped: boolean;
  reason?: string;
  dryRun: boolean;
  today: string;
  cutoffDate: string;
  retentionMonths: number;
  scannedSheets: number;
  archivedSheets: number;
  totalArchived: number;
  details: SheetArchiveDetail[];
  preview?: string;
  updatedAt?: string;
}

/**
 * Hitung tanggal YYYY-MM-DD setelah mundur `months` bulan kalender secara aman
 * (menjaga batas akhir bulan agar misal 31 Mar - 1 bln -> 28/29 Feb).
 */
export function subtractCalendarMonthsYMD(ymd: string, months: number): string {
  const match = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return ymd;
  const year = Number(match[1]);
  const month0 = Number(match[2]) - 1;
  const day = Number(match[3]);

  const totalMonths = year * 12 + month0 - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth0 = ((totalMonths % 12) + 12) % 12;
  const maxDayInTargetMonth = new Date(Date.UTC(targetYear, targetMonth0 + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, maxDayInTargetMonth);

  return `${targetYear}-${String(targetMonth0 + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

function getDateExtractor(
  sheetName: string,
  headerRow: (string | number | null)[]
): { dateColIndex: number; parseYmd: (raw: string | number | null | undefined) => string } {
  if (sheetName === DATA_CLOSING_SHEET || sheetName === DATA_CUTOFF_SHEET) {
    return {
      dateColIndex: 0,
      parseYmd: (raw) => normalizeToYMD(raw),
    };
  }
  if (sheetName === LEAVE_SHEET) {
    return {
      dateColIndex: 3,
      parseYmd: (raw) => normalizeDateKey(raw === null || raw === undefined ? "" : String(raw)),
    };
  }

  // Sheet RAW_<HUB>: deteksi apakah masih memakai kolom A legacy ("district")
  const h0 = String(headerRow[0] ?? "").trim().toLowerCase();
  const h1 = String(headerRow[1] ?? "").trim().toLowerCase();
  const hasLegacyDistrictCol = h0 === "district" || (h0 === "" && h1 === "courier_id");

  return {
    dateColIndex: hasLegacyDistrictCol ? 3 : 2,
    parseYmd: (raw) => normalizeDateKey(raw === null || raw === undefined ? "" : String(raw)),
  };
}

function isNonBlankRow(row: (string | number | null)[] | undefined): boolean {
  if (!row) return false;
  return row.some((cell) => String(cell ?? "").trim() !== "");
}

function buildArchivePreviewText(result: Omit<AutoArchiveResult, "preview">): string {
  const lines = [
    `AUTO ARSIP DATA LAMA (> ${result.retentionMonths} BULAN)`,
    `Tanggal Eksekusi: ${result.today} WIB`,
    `Batas Arsip: data sebelum < ${result.cutoffDate}`,
    `Total Sheet Dipindai: ${result.scannedSheets} sheet`,
    `Total Baris Diarsipkan: ${result.totalArchived} baris (${result.archivedSheets} sheet)`,
    "",
  ];

  if (result.details.length === 0) {
    lines.push("Tidak ada baris data yang lebih lama dari batas arsip.");
  } else {
    for (const d of result.details) {
      lines.push(
        `- ${d.sheetName} -> ${d.archiveSheet}: ${d.archivedCount} baris diarsipkan, ${d.keptCount} baris aktif tersisa`
      );
    }
  }

  return lines.join("\n");
}

/**
 * Arsipkan otomatis baris lama (> `months` bulan, default 2 bulan) dari sheet aktif
 * (`DATA_CLOSING`, `DATA_CUTOFF`, `CUTI_LOG`, dan seluruh `RAW_<HUB>`) ke sheet tersembunyi `ARCHIVE_<NAMA_SHEET>`.
 */
export async function runAutoArchiveOldRows(options?: {
  months?: number;
  dryRun?: boolean;
  force?: boolean;
}): Promise<AutoArchiveResult> {
  const retentionMonths = Math.max(
    1,
    Math.min(24, Math.floor(Number(options?.months) || DEFAULT_ARCHIVE_RETENTION_MONTHS))
  );
  const dryRun = Boolean(options?.dryRun);
  const force = Boolean(options?.force);
  const today = todayWIB();
  const cutoffDate = subtractCalendarMonthsYMD(today, retentionMonths);

  if (!dryRun && !force) {
    const lastRun = await getSetting(LAST_AUTO_ARCHIVE_DATE_KEY, { skipCache: true });
    if (lastRun?.value === today) {
      return {
        skipped: true,
        reason: `Auto arsip hari ini (${today}) sudah dijalankan.`,
        dryRun: false,
        today,
        cutoffDate,
        retentionMonths,
        scannedSheets: 0,
        archivedSheets: 0,
        totalArchived: 0,
        details: [],
      };
    }
  }

  const allTitles = await listSheets();
  const targetSheets = allTitles.filter(
    (name) =>
      name === DATA_CLOSING_SHEET ||
      name === DATA_CUTOFF_SHEET ||
      name === LEAVE_SHEET ||
      (name.startsWith("RAW_") && !name.startsWith(ARCHIVE_PREFIX))
  );

  const rawBySheet = await getRawSheetValuesBatch(targetSheets);
  const details: SheetArchiveDetail[] = [];
  let totalArchived = 0;

  for (const sheetName of targetSheets) {
    const rows = rawBySheet.get(sheetName) || [];
    if (rows.length <= 1) continue;

    const headerRow = rows[0];
    const headerStrings = headerRow.map((cell) => String(cell ?? ""));
    const { dateColIndex, parseYmd } = getDateExtractor(sheetName, headerRow);

    const toArchive: (string | number | null)[][] = [];
    const toKeep: (string | number | null)[][] = [];

    for (let i = 1; i < rows.length; i++) {
      const row = rows[i];
      if (!isNonBlankRow(row)) continue;

      const ymd = parseYmd(row[dateColIndex]);
      if (/^\d{4}-\d{2}-\d{2}$/.test(ymd) && ymd < cutoffDate) {
        toArchive.push(row);
      } else {
        toKeep.push(row);
      }
    }

    if (toArchive.length === 0) continue;

    const archiveSheet = `${ARCHIVE_PREFIX}${sheetName}`;
    if (!dryRun) {
      await ensureSheet(archiveSheet, headerStrings, { hidden: true });
      await appendRows(archiveSheet, toArchive);
      await rewriteSheetRows(sheetName, [headerRow, ...toKeep]);
      invalidateSheetCache(sheetName);
      invalidateSheetCache(archiveSheet);
    }

    totalArchived += toArchive.length;
    details.push({
      sheetName,
      archiveSheet,
      archivedCount: toArchive.length,
      keptCount: toKeep.length,
    });
  }

  const updatedAt = nowWIBTimestamp();
  if (!dryRun) {
    await setSetting({
      key: LAST_AUTO_ARCHIVE_DATE_KEY,
      value: today,
      updatedBy: force ? "manual-owner-archive" : "auto-archive-cron",
    });
    await setSetting({
      key: LAST_AUTO_ARCHIVE_SUMMARY_KEY,
      value: JSON.stringify({
        today,
        cutoffDate,
        retentionMonths,
        scannedSheets: targetSheets.length,
        archivedSheets: details.length,
        totalArchived,
        updatedAt,
      }),
      updatedBy: force ? "manual-owner-archive" : "auto-archive-cron",
    });
  }

  const baseResult: Omit<AutoArchiveResult, "preview"> = {
    skipped: false,
    dryRun,
    today,
    cutoffDate,
    retentionMonths,
    scannedSheets: targetSheets.length,
    archivedSheets: details.length,
    totalArchived,
    details,
    updatedAt,
  };

  return {
    ...baseResult,
    preview: buildArchivePreviewText(baseResult),
  };
}
