import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import {
  ClosingData,
  AnomalyField,
  ClosingRowWithAnomalies,
  CutoffSlot,
  CutoffSnapshotSummary,
} from "@/types/closing";
import { format } from "date-fns";
import { normalizeToYMD } from "./dateUtils";
import { CUTOFF_10_KEYS, CUTOFF_CONFIG, parseCutoffSlot } from "./cutoffUtils";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function formatDate(date: Date | string): string {
  if (!date) return "-";
  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date.trim())) {
    const [y, m, d] = date.trim().split("-");
    return `${d}/${m}/${y}`;
  }
  const d = typeof date === "string" ? new Date(date) : date;
  if (isNaN(d.getTime())) return String(date);
  return format(d, "dd/MM/yyyy");
}

export function formatDateISO(date: Date): string {
  return format(date, "yyyy-MM-dd");
}

export function formatNumber(value: number | null | undefined, decimals = 0): string {
  if (value === null || value === undefined) return "-";
  return value.toLocaleString("id-ID", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined) return "-";
  return `${value.toFixed(1)}%`;
}

// ── Validasi anomali & cross-validation bisnis ───────────────
export function detectAnomalies(
  row: Partial<ClosingData>,
  _previousData?: ClosingData | null,
  cutoff: CutoffSlot = "C3"
): AnomalyField[] {
  const anomalies: AnomalyField[] = [];

  if (!row.nama_hub?.trim())
    anomalies.push({ field: "nama_hub", reason: "Nama hub kosong" });

  // 10 field inti (dipakai di Cutoff 1, Cutoff 2, dan bagian inti Cutoff 3)
  const core10Fields: { key: keyof ClosingData; label: string }[] = [
    { key: "in_hub_transported", label: "Transported" },
    { key: "in_hub_received",    label: "Received" },
    { key: "in_hub_assigning",   label: "Assigning" },
    { key: "in_hub_assigned",    label: "Assigned" },
    { key: "fleet_delivering",   label: "Delivering (Volume)" },
    { key: "fleet_delivered",    label: "Delivered" },
    { key: "fleet_oh_volume",    label: "On-hold Volume" },
    { key: "fleet_oh_total",     label: "On-hold Total" },
    { key: "backlog_total",      label: "Backlog" },
    { key: "total_expedite",     label: "To Expedite" },
  ];

  // 7 field tambahan khusus Cutoff 3 (Closing)
  const closingOnlyFields: { key: keyof ClosingData; label: string }[] = [
    { key: "dedicated_actual_2wh",       label: "Dedicated 2WH" },
    { key: "kurir_plus_actual_2wh",      label: "Kurir Plus 2WH" },
    { key: "dedicated_actual_4wh",       label: "Dedicated 4WH" },
    { key: "mitra_actual_2wh",           label: "Mitra 2WH" },
    { key: "mitra_actual_4wh",           label: "Mitra 4WH" },
    { key: "parcel_sweeper_total",       label: "Parcel Sweeper Total" },
    { key: "parcel_sweeper_scanned_pct", label: "Parcel Sweeper Scanned (%)" },
  ];

  const requiredFields =
    cutoff === "C3" ? [...core10Fields, ...closingOnlyFields] : core10Fields;

  for (const rf of requiredFields) {
    const val = row[rf.key];
    if (val === null || val === undefined || (typeof val === "number" && isNaN(val))) {
      anomalies.push({ field: rf.key, reason: `${rf.label} belum terisi` });
    }
  }

  // Non-negatif
  for (const rf of requiredFields) {
    const v = row[rf.key] as number | null | undefined;
    if (v !== null && v !== undefined && v < 0)
      anomalies.push({ field: rf.key, reason: `${rf.label} tidak boleh negatif (${v})` });
  }

  // Persentase Parcel Sweeper harus 0 - 100% (hanya Cutoff 3)
  if (
    cutoff === "C3" &&
    row.parcel_sweeper_scanned_pct != null &&
    row.parcel_sweeper_scanned_pct > 100
  ) {
    anomalies.push({
      field: "parcel_sweeper_scanned_pct",
      reason: `Parcel Sweeper Scanned (%) tidak boleh lebih dari 100% (${row.parcel_sweeper_scanned_pct}%)`,
    });
  }

  // Cross-check 1: On-hold Volume <= On-hold Total
  if (
    row.fleet_oh_volume != null &&
    row.fleet_oh_total != null &&
    row.fleet_oh_volume > row.fleet_oh_total
  ) {
    anomalies.push({
      field: "fleet_oh_volume",
      reason: `OH Volume (${row.fleet_oh_volume}) > OH Total (${row.fleet_oh_total}) — kolom tertukar?`,
    });
  }

  return anomalies;
}

export function addAnomaliesToRows(
  rows: Partial<ClosingData>[]
): ClosingRowWithAnomalies[] {
  return rows.map((row) => ({ ...row, anomalies: detectAnomalies(row) }));
}

export interface ReportCompletenessResult {
  isComplete: boolean;
  closingSubmitted: boolean;
  closingAnomalies: AnomalyField[];
  hasAnyProductivity: boolean;
  missingProductivityLabels: string[];
  issues: string[];
}

/**
 * Validasi terpusat kelengkapan Report Closing / Cutoff & Daily Productivity untuk sebuah Hub.
 * Digunakan sebagai guard sebelum Confirm & pemberitahuan di Summary Report.
 */
export function evaluateReportCompleteness(
  row: Partial<ClosingData> | null | undefined,
  cutoff: CutoffSlot = "C3"
): ReportCompletenessResult {
  const isIntraday = cutoff !== "C3";
  const slotLabel = isIntraday ? CUTOFF_CONFIG[cutoff].label : "Closing";

  if (!row) {
    return {
      isComplete: false,
      closingSubmitted: false,
      closingAnomalies: [],
      hasAnyProductivity: isIntraday,
      missingProductivityLabels: [],
      issues: [
        isIntraday
          ? `Report ${slotLabel} untuk Hub ini belum tersedia.`
          : "Data Closing & Daily Productivity untuk Hub ini belum tersedia.",
      ],
    };
  }

  const issues: string[] = [];
  const closingSubmitted = Boolean(row.submitted_at && String(row.submitted_at).trim());
  const closingAnomalies = detectAnomalies(row, undefined, cutoff);

  if (!closingSubmitted) {
    issues.push(`Report ${slotLabel} belum disubmit untuk tanggal ini.`);
  } else if (closingAnomalies.length > 0) {
    const previewReasons = closingAnomalies
      .slice(0, 3)
      .map((a) => a.reason)
      .join(", ");
    issues.push(
      `Data ${slotLabel} belum lengkap (${closingAnomalies.length} kolom: ${previewReasons}${closingAnomalies.length > 3 ? ", ..." : ""}).`
    );
  }

  if (isIntraday) {
    return {
      isComplete: closingSubmitted && closingAnomalies.length === 0,
      closingSubmitted,
      closingAnomalies,
      hasAnyProductivity: true,
      missingProductivityLabels: [],
      issues,
    };
  }

  const prodPairs: {
    prod: number | null | undefined;
    actual: number | null | undefined;
    label: string;
  }[] = [
    { prod: row.prod_2w_dedicated, actual: row.dedicated_actual_2wh, label: "2W Dedicated" },
    { prod: row.prod_2w_kurir_plus, actual: row.kurir_plus_actual_2wh, label: "2W Kurir Plus" },
    { prod: row.prod_4w_dedicated, actual: row.dedicated_actual_4wh, label: "4W Dedicated" },
    { prod: row.prod_2w_mitra, actual: row.mitra_actual_2wh, label: "2W Mitra" },
    { prod: row.prod_4w_mitra, actual: row.mitra_actual_4wh, label: "4W Mitra" },
  ];

  const hasAnyProductivity = prodPairs.some(
    (p) => p.prod !== null && p.prod !== undefined
  );
  const missingProductivityLabels = prodPairs
    .filter((p) => (p.actual ?? 0) > 0 && (p.prod === null || p.prod === undefined))
    .map((p) => p.label);

  if (!hasAnyProductivity) {
    issues.push("Daily Productivity belum diupload / masih kosong.");
  } else if (missingProductivityLabels.length > 0) {
    issues.push(
      `Daily Productivity belum lengkap untuk fleet aktif: ${missingProductivityLabels.join(", ")}.`
    );
  }

  const isComplete =
    closingSubmitted &&
    closingAnomalies.length === 0 &&
    hasAnyProductivity &&
    missingProductivityLabels.length === 0;

  return {
    isComplete,
    closingSubmitted,
    closingAnomalies,
    hasAnyProductivity,
    missingProductivityLabels,
    issues,
  };
}

export function computeTotalVolume(row: Partial<ClosingData>): number | null {
  const hasAnyVolumeField =
    row.in_hub_transported !== null && row.in_hub_transported !== undefined ||
    row.in_hub_received !== null && row.in_hub_received !== undefined ||
    row.in_hub_assigning !== null && row.in_hub_assigning !== undefined ||
    row.in_hub_assigned !== null && row.in_hub_assigned !== undefined ||
    row.fleet_delivering !== null && row.fleet_delivering !== undefined ||
    row.fleet_delivered !== null && row.fleet_delivered !== undefined ||
    row.fleet_oh_volume !== null && row.fleet_oh_volume !== undefined;

  if (!hasAnyVolumeField) return null;
  return (
    (row.in_hub_transported || 0) +
    (row.in_hub_received || 0) +
    (row.in_hub_assigning || 0) +
    (row.in_hub_assigned || 0) +
    (row.fleet_delivering || 0) +
    (row.fleet_delivered || 0) +
    (row.fleet_oh_volume || 0)
  );
}

export function toCutoffSnapshot(
  row: ClosingData,
  cutoff: CutoffSlot
): CutoffSnapshotSummary {
  return {
    cutoff,
    submitted_at: row.submitted_at || "",
    submitted_by: row.submitted_by || "",
    total_volume: computeTotalVolume(row),
    in_hub_transported: row.in_hub_transported ?? null,
    in_hub_received: row.in_hub_received ?? null,
    fleet_delivering: row.fleet_delivering ?? null,
    fleet_delivered: row.fleet_delivered ?? null,
    fleet_oh_volume: row.fleet_oh_volume ?? null,
    backlog_total: row.backlog_total ?? null,
    total_expedite: row.total_expedite ?? null,
  };
}

// ── Konversi ClosingData ↔ Sheets row ───────────────────────
// Urutan WAJIB sama persis dengan header DATA_CLOSING (22 kolom)
export function closingDataToRow(
  data: ClosingData,
  submittedAt: string,
  submittedBy: string
): (string | number | null)[] {
  return [
    normalizeToYMD(data.tanggal),             // [0]
    data.nama_hub,                            // [1]
    data.in_hub_transported         ?? "",    // [2]
    data.in_hub_received            ?? "",    // [3]
    data.in_hub_assigning           ?? "",    // [4]
    data.in_hub_assigned            ?? "",    // [5]
    data.fleet_delivering           ?? "",    // [6]
    data.fleet_delivered            ?? "",    // [7]
    data.fleet_oh_volume            ?? "",    // [8]
    data.fleet_oh_total             ?? "",    // [9]
    data.dedicated_actual_2wh       ?? "",    // [10]
    data.kurir_plus_actual_2wh      ?? "",    // [11]
    data.dedicated_actual_4wh       ?? "",    // [12]
    data.mitra_actual_2wh           ?? "",    // [13]
    data.mitra_actual_4wh           ?? "",    // [14]
    data.backlog_total              ?? "",    // [15]
    data.total_expedite             ?? "",    // [16]
    submittedAt,                              // [17]
    submittedBy,                              // [18]
    data.parcel_sweeper_total       ?? "",    // [19]
    data.parcel_sweeper_scanned_pct ?? "",    // [20]
    (data.manual_fields || []).join(","),     // [21]
  ];
}

/**
 * Parse angka dari nilai cell Sheets (UNFORMATTED_VALUE ataupun legacy string)
 */
export function parseSheetNumber(v: unknown): number | null {
  if (v === null || v === undefined || v === "" || v === "-") return null;
  if (typeof v === "number") return isNaN(v) ? null : v;
  const s = String(v).trim();
  if (!s || s === "-") return null;
  // Jika sudah angka murni (hasil UNFORMATTED_VALUE)
  const direct = Number(s);
  if (!isNaN(direct)) return direct;
  // Fallback untuk string terformat lama
  let clean = s.replace(/[%\s]/g, "");
  if (clean.includes(".") && clean.includes(",")) {
    clean = clean.replace(/\./g, "").replace(",", ".");
  } else if (clean.includes(",")) {
    const parts = clean.split(",");
    clean = parts[1]?.length <= 2 ? clean.replace(",", ".") : clean.replace(/,/g, "");
  } else if (clean.includes(".")) {
    const parts = clean.split(".");
    if (parts[1]?.length === 3) clean = clean.replace(/\./g, "");
  }
  const f = parseFloat(clean);
  return isNaN(f) ? null : f;
}

export function rowToClosingData(row: string[]): ClosingData {
  const n = parseSheetNumber;
  return {
    tanggal:                    normalizeToYMD(row[0] || ""),
    nama_hub:                   row[1]  || "",
    in_hub_transported:         n(row[2]),
    in_hub_received:            n(row[3]),
    in_hub_assigning:           n(row[4]),
    in_hub_assigned:            n(row[5]),
    fleet_delivering:           n(row[6]),
    fleet_delivered:            n(row[7]),
    fleet_oh_volume:            n(row[8]),
    fleet_oh_total:             n(row[9]),
    dedicated_actual_2wh:       n(row[10]),
    kurir_plus_actual_2wh:      n(row[11]),
    dedicated_actual_4wh:       n(row[12]),
    mitra_actual_2wh:           n(row[13]),
    mitra_actual_4wh:           n(row[14]),
    backlog_total:              n(row[15]),
    total_expedite:             n(row[16]),
    submitted_at:               row[17] || "",
    submitted_by:               row[18] || "",
    parcel_sweeper_total:       n(row[19]),
    parcel_sweeper_scanned_pct: n(row[20]),
    manual_fields:              (row[21] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

// ── Sheet DATA_CUTOFF (khusus Cutoff 1 & Cutoff 2) ───────────
export const DATA_CUTOFF_SHEET = "DATA_CUTOFF";

export const DATA_CUTOFF_HEADER = [
  "tanggal",
  "cutoff",
  "nama_hub",
  "in_hub_transported",
  "in_hub_received",
  "in_hub_assigning",
  "in_hub_assigned",
  "fleet_delivering",
  "fleet_delivered",
  "fleet_oh_volume",
  "fleet_oh_total",
  "backlog_total",
  "total_expedite",
  "submitted_at",
  "submitted_by",
  "manual_fields",
];

export function cutoffDataToRow(
  data: ClosingData,
  cutoff: "C1" | "C2",
  submittedAt: string,
  submittedBy: string
): (string | number | null)[] {
  const allowedManualSet = new Set<string>(CUTOFF_10_KEYS as string[]);
  const filteredManual = (data.manual_fields || []).filter((f) =>
    allowedManualSet.has(f)
  );
  return [
    normalizeToYMD(data.tanggal),     // [0]
    cutoff,                           // [1]
    data.nama_hub,                    // [2]
    data.in_hub_transported ?? "",    // [3]
    data.in_hub_received    ?? "",    // [4]
    data.in_hub_assigning   ?? "",    // [5]
    data.in_hub_assigned    ?? "",    // [6]
    data.fleet_delivering   ?? "",    // [7]
    data.fleet_delivered    ?? "",    // [8]
    data.fleet_oh_volume    ?? "",    // [9]
    data.fleet_oh_total     ?? "",    // [10]
    data.backlog_total      ?? "",    // [11]
    data.total_expedite     ?? "",    // [12]
    submittedAt,                      // [13]
    submittedBy,                      // [14]
    filteredManual.join(","),         // [15]
  ];
}

export function rowToCutoffClosingData(
  row: string[]
): ClosingData & { cutoff_slot: CutoffSlot } {
  const n = parseSheetNumber;
  const slot = parseCutoffSlot(row[1], "C1");
  return {
    tanggal:                    normalizeToYMD(row[0] || ""),
    cutoff_slot:                slot,
    nama_hub:                   row[2] || "",
    in_hub_transported:         n(row[3]),
    in_hub_received:            n(row[4]),
    in_hub_assigning:           n(row[5]),
    in_hub_assigned:            n(row[6]),
    fleet_delivering:           n(row[7]),
    fleet_delivered:            n(row[8]),
    fleet_oh_volume:            n(row[9]),
    fleet_oh_total:             n(row[10]),
    dedicated_actual_2wh:       null,
    kurir_plus_actual_2wh:      null,
    dedicated_actual_4wh:       null,
    mitra_actual_2wh:           null,
    mitra_actual_4wh:           null,
    backlog_total:              n(row[11]),
    total_expedite:             n(row[12]),
    submitted_at:               row[13] || "",
    submitted_by:               row[14] || "",
    parcel_sweeper_total:       null,
    parcel_sweeper_scanned_pct: null,
    manual_fields:              (row[15] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  };
}

// ── Color coding ─────────────────────────────────────────────
export type RowColor = "green" | "yellow" | "red" | "orange" | "default";

export function getRowColor(
  delivered: number | null | undefined,
  transported: number | null | undefined,
  hasData: boolean
): RowColor {
  if (!hasData) return "orange";
  if (delivered === null || delivered === undefined) return "default";
  if (transported === null || transported === undefined || transported === 0) return "default";
  const rate = (delivered / transported) * 100;
  if (rate >= 98) return "green";
  if (rate >= 95) return "yellow";
  return "red";
}

export function getRowColorClass(color: RowColor): string {
  switch (color) {
    case "green":  return "bg-green-50 hover:bg-green-100";
    case "yellow": return "bg-yellow-50 hover:bg-yellow-100";
    case "red":    return "bg-red-50 hover:bg-red-100";
    case "orange": return "bg-orange-50 hover:bg-orange-100";
    default:       return "hover:bg-gray-50";
  }
}
