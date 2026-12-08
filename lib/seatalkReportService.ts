import { NextRequest } from "next/server";
import { auth } from "./auth";
import { isOwnerAdminEmail, OWNER_ADMIN_EMAIL } from "./authConstants";
import { normalizeToYMD, nowWIBTimestamp, parseTimestamp, todayWIB } from "./dateUtils";
import { getDailyProductivityByHubs, HubDailyProductivity } from "./productivityService";
import { getSeaTalkWebhookUrl, getSetting, setSetting } from "./settingsService";
import {
  appendRow,
  batchGetSheetData,
  ensureSheet,
  getSheetData,
  invalidateSheetCache,
  sortSheetByDateKey,
  updateRow,
} from "./sheets";
import { getAllHubs, getAllUserMappings, splitHubList } from "./userMapping";
import {
  computeTotalVolume,
  cutoffDataToRow,
  DATA_CUTOFF_HEADER,
  DATA_CUTOFF_SHEET,
  detectAnomalies,
  evaluateReportCompleteness,
  formatDate,
  formatNumber,
  rowToClosingData,
  rowToCutoffClosingData,
  toCutoffSnapshot,
} from "./utils";
import { CUTOFF_CONFIG, getWibClockInfo } from "./cutoffUtils";
import {
  DailySummaryHubRow,
  generateDailySummaryImageBase64,
} from "./seatalkSummaryImage";
import { generateHubConfirmImageBase64 } from "./seatalkHubConfirmImage";
import { runAutoArchiveOldRows } from "./archiveService";
import { ClosingData, CutoffSlot, CutoffSnapshotSummary } from "@/types/closing";

const DATA_CLOSING_SHEET = "DATA_CLOSING";
const SEATALK_MAX_TEXT_BYTES = 3800;
const LAST_REMINDER_KEY = "seatalk_last_reminder_ymd";
const LAST_SUMMARY_KEY = "seatalk_last_summary_ymd";
const LAST_SOKO_CONFIRM_KEY = "seatalk_last_soko_confirm_ymd";
const LAST_SOKO_CONFIRM_C1_KEY = "seatalk_last_soko_confirm_c1_ymd";
const LAST_SOKO_CONFIRM_C2_KEY = "seatalk_last_soko_confirm_c2_ymd";
const AUTO_CONFIRM_SOKO_HUB = "Soko Hub";
const inFlightSokoConfirmKeys = new Set<string>();

export function getLastSokoConfirmSettingKey(cutoff: CutoffSlot): string {
  if (cutoff === "C1") return LAST_SOKO_CONFIRM_C1_KEY;
  if (cutoff === "C2") return LAST_SOKO_CONFIRM_C2_KEY;
  return LAST_SOKO_CONFIRM_KEY;
}

export function detectSokoAutoConfirmSlot(now: Date = new Date()): CutoffSlot {
  const { elapsedSec } = getWibClockInfo(now);
  if (elapsedSec >= 8 * 3600 && elapsedSec <= 10 * 3600) return "C1";
  if (elapsedSec >= 12 * 3600 && elapsedSec <= 15 * 3600) return "C2";
  return "C3";
}

function keepLatestRowsByHub(rows: ClosingData[]): Map<string, ClosingData> {
  const map = new Map<string, ClosingData>();
  for (const parsed of rows) {
    const key = parsed.nama_hub.toLowerCase().trim();
    if (!key) continue;
    const prev = map.get(key);
    if (
      !prev ||
      (parseTimestamp(parsed.submitted_at)?.getTime() ?? 0) >=
        (parseTimestamp(prev.submitted_at)?.getTime() ?? 0)
    ) {
      map.set(key, parsed);
    }
  }
  return map;
}

/**
 * Simpan/timpa (upsert) 1 baris laporan Cutoff 1 atau Cutoff 2 pada sheet DATA_CUTOFF.
 */
export async function upsertCutoffReportRow(params: {
  data: ClosingData;
  cutoff: "C1" | "C2";
  submittedBy: string;
  submittedAt?: string;
}): Promise<{ hubName: string; overwritten: boolean; submittedAt: string }> {
  const targetDate = normalizeToYMD(params.data.tanggal || todayWIB());
  await ensureSheet(DATA_CUTOFF_SHEET, DATA_CUTOFF_HEADER);

  const [sheetData, allHubs] = await Promise.all([
    getSheetData(DATA_CUTOFF_SHEET, { skipCache: true }),
    getAllHubs().catch(() => [] as string[]),
  ]);

  const inputKey = params.data.nama_hub.toLowerCase().trim();
  const canonicalHub =
    allHubs.find((h) => h.toLowerCase().trim() === inputKey) ||
    params.data.nama_hub.trim();

  let existingRowIndex: number | null = null;
  let resolvedHubName = canonicalHub;

  for (let i = 1; i < sheetData.length; i++) {
    const r = sheetData[i];
    if (!r || r.length < 3) continue;
    if (
      normalizeToYMD(r[0]) === targetDate &&
      r[1]?.toUpperCase().trim() === params.cutoff &&
      r[2]?.toLowerCase().trim() === inputKey
    ) {
      existingRowIndex = i + 1;
      if (r[2]?.trim()) {
        resolvedHubName = canonicalHub || r[2].trim();
      }
      break;
    }
  }

  const submittedAt = params.submittedAt || nowWIBTimestamp();
  const payload: ClosingData = {
    ...params.data,
    tanggal: targetDate,
    nama_hub: resolvedHubName,
    cutoff_slot: params.cutoff,
  };
  const rowValues = cutoffDataToRow(
    payload,
    params.cutoff,
    submittedAt,
    params.submittedBy
  );

  let overwritten = false;
  if (existingRowIndex) {
    await updateRow(DATA_CUTOFF_SHEET, existingRowIndex, rowValues);
    overwritten = true;
  } else {
    await appendRow(DATA_CUTOFF_SHEET, rowValues);
  }
  await sortSheetByDateKey(DATA_CUTOFF_SHEET, 0, normalizeToYMD);

  return { hubName: resolvedHubName, overwritten, submittedAt };
}

const EXPECTED_API_KEY =
  process.env.AUTO_UPLOAD_API_KEY || "spx-soko-jtt08-secure-2026";

export function shiftYMD(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function parseHHMMToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

/**
 * Guard jendela waktu WIB untuk mencegah cron eksternal yang telat berjam-jam
 * mengirim laporan/reminder di luar jam semestinya.
 * Dilewati bila `force=1` atau `dryRun=1`.
 */
export function checkWibCronWindow(
  options: { force?: boolean; dryRun?: boolean } | undefined,
  jobLabel: string,
  startHHMM: string,
  endHHMM: string,
  now: Date = new Date()
): { allowed: true } | { allowed: false; currentWIB: string; reason: string } {
  if (options?.force || options?.dryRun) {
    return { allowed: true };
  }
  const wib = new Date(now.getTime() + 7 * 60 * 60 * 1000);
  const hh = wib.getUTCHours();
  const mm = wib.getUTCMinutes();
  const nowMinutes = hh * 60 + mm;
  const startMinutes = parseHHMMToMinutes(startHHMM);
  const endMinutes = parseHHMMToMinutes(endHHMM);
  const currentWIB = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;

  if (nowMinutes < startMinutes || nowMinutes > endMinutes) {
    return {
      allowed: false,
      currentWIB,
      reason: `Di luar jendela waktu ${jobLabel} (${startHHMM}–${endHHMM} WIB). Saat ini ${currentWIB} WIB.`,
    };
  }
  return { allowed: true };
}

/**
 * Validasi otorisasi untuk cron endpoints:
 * Menerima x-api-key, Authorization: Bearer <CRON_SECRET>, ?api_key=..., atau sesi Owner login.
 */
export async function isAuthorizedCronOrOwner(req: NextRequest): Promise<boolean> {
  const apiKey =
    req.headers.get("x-api-key") ||
    req.nextUrl.searchParams.get("api_key") ||
    "";
  if (apiKey && apiKey === EXPECTED_API_KEY) {
    return true;
  }

  const cronSecret = process.env.CRON_SECRET;
  const authHeader = req.headers.get("authorization") || "";
  if (cronSecret && authHeader === `Bearer ${cronSecret}`) {
    return true;
  }

  const session = await auth();
  if (session?.user?.email && isOwnerAdminEmail(session.user.email)) {
    return true;
  }
  return false;
}

interface HubPicInfo {
  emails: string[];
  names: string[];
}

async function buildHubPicMap(): Promise<Map<string, HubPicInfo>> {
  const mappings = await getAllUserMappings();
  const map = new Map<string, { emails: Set<string>; names: Set<string> }>();

  for (const m of mappings) {
    if (m.status !== "active" || !m.email) continue;
    const hubs = splitHubList(m.nama_hub);
    for (const h of hubs) {
      const key = h.toLowerCase().trim();
      if (!key) continue;
      let entry = map.get(key);
      if (!entry) {
        entry = { emails: new Set<string>(), names: new Set<string>() };
        map.set(key, entry);
      }
      entry.emails.add(m.email.trim().toLowerCase());
      if (m.nama_user?.trim()) {
        entry.names.add(m.nama_user.trim());
      }
    }
  }

  const out = new Map<string, HubPicInfo>();
  for (const [k, v] of map.entries()) {
    out.set(k, {
      emails: Array.from(v.emails),
      names: Array.from(v.names),
    });
  }
  return out;
}

function formatPicMentions(info?: HubPicInfo): string {
  if (!info || info.emails.length === 0) return "";
  return (
    " " +
    info.emails
      .map((e) => `<mention-tag target="seatalk://user?email=${e}"/>`)
      .join(" ")
  );
}

function splitUtf8Chunks(text: string, maxBytes: number): string[] {
  const lines = text.split("\n");
  const chunks: string[] = [];
  let current = "";

  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      current = candidate;
    } else {
      if (current) chunks.push(current);
      if (Buffer.byteLength(line, "utf8") <= maxBytes) {
        current = line;
      } else {
        chunks.push(Buffer.from(line, "utf8").subarray(0, maxBytes).toString("utf8"));
        current = "";
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export async function sendSeaTalkImageMessage(
  webhookUrl: string,
  base64Content: string
): Promise<void> {
  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      tag: "image",
      image_base64: {
        content: base64Content,
      },
    }),
  });

  const text = await res.text();
  let json: { code?: number; message?: string } | null = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Abaikan response non-JSON
  }

  if (!res.ok || (json?.code !== undefined && json.code !== 0)) {
    throw new Error(
      `SeaTalk webhook image error (${res.status}): ${json?.message || text || "Unknown"}`
    );
  }
}

export async function sendSeaTalkTextMessage(
  webhookUrl: string,
  content: string
): Promise<{ ok: boolean }> {
  const chunks = splitUtf8Chunks(content, SEATALK_MAX_TEXT_BYTES);

  for (let i = 0; i < chunks.length; i++) {
    // Jangan kirim mentioned_email_list agar SeaTalk tidak menaruh daftar @mention di bagian atas pesan;
    // mention @email sudah ditampilkan inline tepat di samping nama masing-masing Hub.
    const res = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tag: "text",
        text: {
          content: chunks[i],
          at_all: false,
        },
      }),
    });

    const text = await res.text();
    let json: { code?: number; message?: string } | null = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Abaikan response non-JSON
    }

    if (!res.ok || (json?.code !== undefined && json.code !== 0)) {
      throw new Error(
        `SeaTalk webhook error (${res.status}): ${json?.message || text || "Unknown"}`
      );
    }
  }

  return { ok: true };
}

async function loadClosingSnapshotForDate(targetDate: string): Promise<{
  allHubs: string[];
  closingByHub: Map<string, ClosingData>;
  prodByHub: Map<string, HubDailyProductivity>;
  picByHub: Map<string, HubPicInfo>;
}> {
  const [sheetData, allHubs, picByHub] = await Promise.all([
    getSheetData(DATA_CLOSING_SHEET, { skipCache: true }),
    getAllHubs(),
    buildHubPicMap(),
  ]);

  const closingByHub = new Map<string, ClosingData>();
  for (let i = 1; i < sheetData.length; i++) {
    const r = sheetData[i];
    if (!r || r.length < 2) continue;
    if (normalizeToYMD(r[0]) !== targetDate) continue;
    const parsed = rowToClosingData(r);
    const key = parsed.nama_hub.toLowerCase().trim();
    if (!key) continue;

    const prev = closingByHub.get(key);
    if (
      !prev ||
      (parseTimestamp(parsed.submitted_at)?.getTime() ?? 0) >=
        (parseTimestamp(prev.submitted_at)?.getTime() ?? 0)
    ) {
      closingByHub.set(key, parsed);
    }
  }

  const prodByHub = await getDailyProductivityByHubs(allHubs, targetDate).catch(
    () => new Map<string, HubDailyProductivity>()
  );

  return { allHubs, closingByHub, prodByHub, picByHub };
}

function hasAnyProductivityValue(prod?: HubDailyProductivity): boolean {
  if (!prod) return false;
  return (
    prod.prod_2w_dedicated !== null ||
    prod.prod_2w_kurir_plus !== null ||
    prod.prod_4w_dedicated !== null ||
    prod.prod_2w_mitra !== null ||
    prod.prod_4w_mitra !== null
  );
}

/**
 * Job 1 (23:20 WIB): Reminder ke SeaTalk men-tag PIC Hub yang belum closing hari ini.
 */
export async function runClosingReminderJob(options?: {
  targetDate?: string;
  force?: boolean;
  dryRun?: boolean;
}) {
  const targetDate = normalizeToYMD(options?.targetDate || todayWIB());

  const windowCheck = checkWibCronWindow(
    options,
    "Reminder Closing 23:20",
    "23:00",
    "23:58"
  );
  if (!windowCheck.allowed) {
    return {
      skipped: true,
      reason: windowCheck.reason,
      currentWIB: windowCheck.currentWIB,
      targetDate,
    };
  }

  if (!options?.force && !options?.dryRun) {
    const lastSent = await getSetting(LAST_REMINDER_KEY, { skipCache: true });
    if (lastSent?.value === targetDate) {
      return {
        skipped: true,
        reason: `Reminder untuk tanggal ${targetDate} sudah pernah dikirim.`,
        targetDate,
      };
    }
  }

  const webhookUrl = await getSeaTalkWebhookUrl({ skipCache: true });
  if (!webhookUrl && !options?.dryRun) {
    throw new Error("Webhook SeaTalk belum dikonfigurasi di menu Settings.");
  }

  const { allHubs, closingByHub, picByHub } =
    await loadClosingSnapshotForDate(targetDate);

  const missingHubs: { hub: string; picText: string; emails: string[] }[] = [];
  let closedCount = 0;
  const mentionEmails = new Set<string>();

  for (const hubName of allHubs) {
    const key = hubName.toLowerCase().trim();
    const row = closingByHub.get(key);
    if (row?.submitted_at) {
      closedCount++;
    } else {
      const pic = picByHub.get(key);
      for (const em of pic?.emails || []) mentionEmails.add(em);
      missingHubs.push({
        hub: hubName,
        picText: formatPicMentions(pic),
        emails: pic?.emails || [],
      });
    }
  }

  missingHubs.sort((a, b) => a.hub.localeCompare(b.hub, "id"));

  const lines: string[] =
    missingHubs.length === 0
      ? [
          `✅ REMINDER CLOSING 23:20 WIB — JTT08`,
          `Tanggal: ${formatDate(targetDate)}`,
          `Selamat! Semua ${allHubs.length} Hub sudah mengisi Closing hari ini.`,
        ]
      : [
          `⏰ REMINDER CLOSING HARIAN (23:20 WIB) — JTT08`,
          `Tanggal: ${formatDate(targetDate)}`,
          `Progres Saat Ini: ${closedCount}/${allHubs.length} Hub Sudah Closing • ${missingHubs.length} Hub Belum Closing`,
          "",
          `⚠️ HUB BELUM CLOSING (Mohon segera submit sebelum 23:59 WIB):`,
          ...missingHubs.map((item, idx) => `${idx + 1}. ${item.hub}${item.picText}`),
        ];

  const messageText = lines.join("\n");
  const mentionList = Array.from(mentionEmails);

  if (!options?.dryRun) {
    await sendSeaTalkTextMessage(webhookUrl, messageText);
    if (!options?.force) {
      await setSetting({
        key: LAST_REMINDER_KEY,
        value: targetDate,
        updatedBy: "cron-reminder-2320",
      });
    }
  }

  return {
    skipped: false,
    targetDate,
    totalHubs: allHubs.length,
    closedCount,
    missingCount: missingHubs.length,
    mentionedCount: mentionList.length,
    preview: messageText,
  };
}

/**
 * Job 2 (00:05 WIB): Summary otomatis keseluruhan Hub (kemarin), termasuk mention PIC untuk:
 * - Belum mengisi report Closing
 * - Report tidak lengkap / ada kolom kosong (termasuk Productivity kosong)
 * - Masih ada gantungan Delivering (fleet_delivering > 0)
 * - Masih ada gantungan On-Hold (fleet_oh_volume > 0)
 */
export async function runDailySummaryJob(options?: {
  targetDate?: string;
  force?: boolean;
  dryRun?: boolean;
}) {
  // Jam 00:05 WIB merangkum operasional hari kemarin (H-1) secara default
  const defaultDate = shiftYMD(todayWIB(), -1);
  const targetDate = normalizeToYMD(options?.targetDate || defaultDate);

  const windowCheck = checkWibCronWindow(
    options,
    "Daily Summary 00:05",
    "00:00",
    "02:00"
  );
  if (!windowCheck.allowed) {
    return {
      skipped: true,
      reason: windowCheck.reason,
      currentWIB: windowCheck.currentWIB,
      targetDate,
    };
  }

  if (!options?.force && !options?.dryRun) {
    const lastSent = await getSetting(LAST_SUMMARY_KEY, { skipCache: true });
    if (lastSent?.value === targetDate) {
      return {
        skipped: true,
        reason: `Summary untuk tanggal ${targetDate} sudah pernah dikirim.`,
        targetDate,
      };
    }
  }

  const webhookUrl = await getSeaTalkWebhookUrl({ skipCache: true });
  if (!webhookUrl && !options?.dryRun) {
    throw new Error("Webhook SeaTalk belum dikonfigurasi di menu Settings.");
  }

  const { allHubs, closingByHub, prodByHub, picByHub } =
    await loadClosingSnapshotForDate(targetDate);

  let closedCount = 0;
  let totalVolumeAll = 0;
  let totalDeliveredAll = 0;
  let totalBacklogAll = 0;
  let totalExpediteAll = 0;
  let totalDeliveringAll = 0;
  let totalOhVolAll = 0;
  let prodFilledCount = 0;
  let manualHubCount = 0;

  const hubRows: DailySummaryHubRow[] = [];
  const missingClosing: { hub: string; picText: string; hasProd: boolean }[] = [];
  const incompleteOrEmpty: { hub: string; picText: string; note: string }[] = [];
  const deliveringGantungan: { hub: string; picText: string; count: number }[] = [];
  const onholdGantungan: { hub: string; picText: string; vol: number; total: number }[] = [];

  const mentionEmails = new Set<string>();
  const addHubPics = (hubKey: string) => {
    const pic = picByHub.get(hubKey);
    for (const em of pic?.emails || []) mentionEmails.add(em);
  };

  for (const hubName of allHubs) {
    const key = hubName.toLowerCase().trim();
    const row = closingByHub.get(key);
    const prod = prodByHub.get(key);
    const hasProd = hasAnyProductivityValue(prod);
    if (hasProd) prodFilledCount++;

    const pic = picByHub.get(key);
    const picText = formatPicMentions(pic);

    if (!row || !row.submitted_at) {
      addHubPics(key);
      missingClosing.push({ hub: hubName, picText, hasProd });
      hubRows.push({
        hub: hubName,
        closingStatus: "Belum",
        missingCols: 0,
        hasProd,
        volume: 0,
        delivered: 0,
        delivering: 0,
        ohVol: 0,
        backlog: 0,
      });
      continue;
    }

    closedCount++;
    if ((row.manual_fields?.length || 0) > 0) {
      manualHubCount++;
    }

    const vol =
      (row.in_hub_transported || 0) +
      (row.in_hub_received || 0) +
      (row.in_hub_assigning || 0) +
      (row.in_hub_assigned || 0) +
      (row.fleet_delivering || 0) +
      (row.fleet_delivered || 0) +
      (row.fleet_oh_volume || 0);

    totalVolumeAll += vol;
    totalDeliveredAll += row.fleet_delivered || 0;
    totalBacklogAll += row.backlog_total || 0;
    totalExpediteAll += row.total_expedite || 0;
    totalDeliveringAll += row.fleet_delivering || 0;
    totalOhVolAll += row.fleet_oh_volume || 0;

    // Cek report kosong / kurang (kolom closing wajib kosong atau belum upload productivity)
    const anomalies = detectAnomalies(row);
    hubRows.push({
      hub: hubName,
      closingStatus: anomalies.length > 0 ? "Kurang" : "OK",
      missingCols: anomalies.length,
      hasProd,
      volume: vol,
      delivered: row.fleet_delivered || 0,
      delivering: row.fleet_delivering || 0,
      ohVol: row.fleet_oh_volume || 0,
      backlog: row.backlog_total || 0,
    });
    const completeness = evaluateReportCompleteness({
      ...row,
      prod_2w_dedicated: prod?.prod_2w_dedicated ?? null,
      prod_2w_kurir_plus: prod?.prod_2w_kurir_plus ?? null,
      prod_4w_dedicated: prod?.prod_4w_dedicated ?? null,
      prod_2w_mitra: prod?.prod_2w_mitra ?? null,
      prod_4w_mitra: prod?.prod_4w_mitra ?? null,
    });
    const missingNotes: string[] = [];
    if (anomalies.length > 0) {
      missingNotes.push(`Closing belum lengkap (${anomalies.length} kolom)`);
    }
    if (!hasProd) {
      missingNotes.push("Productivity kosong");
    } else if (completeness.missingProductivityLabels.length > 0) {
      missingNotes.push(
        `Productivity belum lengkap (${completeness.missingProductivityLabels.join(", ")})`
      );
    }
    if (missingNotes.length > 0) {
      addHubPics(key);
      incompleteOrEmpty.push({
        hub: hubName,
        picText,
        note: missingNotes.join(" & "),
      });
    }

    if ((row.fleet_delivering || 0) > 0) {
      addHubPics(key);
      deliveringGantungan.push({
        hub: hubName,
        picText,
        count: row.fleet_delivering || 0,
      });
    }

    if ((row.fleet_oh_volume || 0) > 0) {
      addHubPics(key);
      onholdGantungan.push({
        hub: hubName,
        picText,
        vol: row.fleet_oh_volume || 0,
        total: row.fleet_oh_total || row.fleet_oh_volume || 0,
      });
    }
  }

  hubRows.sort((a, b) => a.hub.localeCompare(b.hub, "id"));
  missingClosing.sort((a, b) => a.hub.localeCompare(b.hub, "id"));
  incompleteOrEmpty.sort((a, b) => a.hub.localeCompare(b.hub, "id"));
  deliveringGantungan.sort((a, b) => b.count - a.count || a.hub.localeCompare(b.hub, "id"));
  onholdGantungan.sort((a, b) => b.vol - a.vol || a.hub.localeCompare(b.hub, "id"));

  const backlogPctAll =
    totalVolumeAll > 0 ? ((totalBacklogAll / totalVolumeAll) * 100).toFixed(1) : "0.0";

  const lines: string[] = [
    `📊 DAILY SUMMARY CLOSING REPORT (00:05 WIB) — JTT08`,
    `Tanggal Operasional: ${formatDate(targetDate)}`,
    `Status Submit: ${closedCount}/${allHubs.length} Hub Closing • ${prodFilledCount}/${allHubs.length} Hub Productivity`,
    `Total Keseluruhan: Vol ${formatNumber(totalVolumeAll)} | Delvd ${formatNumber(totalDeliveredAll)} | Backlog ${formatNumber(totalBacklogAll)} (${backlogPctAll}%) | Expedite ${formatNumber(totalExpediteAll)} | OH Vol ${formatNumber(totalOhVolAll)}`,
    "",
    `❌ BELUM MENGISI REPORT (${missingClosing.length} Hub):`,
    ...(missingClosing.length > 0
      ? missingClosing.map(
          (h, idx) =>
            `${idx + 1}. ${h.hub}${h.picText}${h.hasProd ? " (Closing kosong)" : " (Closing & Productivity kosong)"}`
        )
      : ["- Semua Hub sudah mengisi Closing -"]),
    "",
    `⚠️ REPORT KOSONG / BELUM LENGKAP (${incompleteOrEmpty.length} Hub):`,
    ...(incompleteOrEmpty.length > 0
      ? incompleteOrEmpty.map((h, idx) => `${idx + 1}. ${h.hub}${h.picText} [${h.note}]`)
      : ["- Semua Hub yang closing datanya lengkap termasuk Productivity -"]),
    "",
    `🚚 MASIH ADA GANTUNGAN DELIVERING (${deliveringGantungan.length} Hub):`,
    ...(deliveringGantungan.length > 0
      ? deliveringGantungan.map(
          (h, idx) => `${idx + 1}. ${h.hub}${h.picText}: ${formatNumber(h.count)} pkt`
        )
      : ["- Clear, tidak ada gantungan Delivering (0) -"]),
    "",
    `⏸️ MASIH ADA GANTUNGAN ON-HOLD (${onholdGantungan.length} Hub):`,
    ...(onholdGantungan.length > 0
      ? onholdGantungan.map(
          (h, idx) =>
            `${idx + 1}. ${h.hub}${h.picText}: ${formatNumber(h.vol)} pkt (OH Total ${formatNumber(h.total)})`
        )
      : ["- Clear, tidak ada gantungan On-Hold (0) -"]),
  ];

  const messageText = lines.join("\n");
  const mentionList = Array.from(mentionEmails);

  const summaryImage = await generateDailySummaryImageBase64({
    targetDate,
    totalHubs: allHubs.length,
    closedCount,
    prodFilledCount,
    totalVolumeAll,
    totalDeliveredAll,
    totalBacklogAll,
    backlogPctAll,
    totalExpediteAll,
    totalDeliveringAll,
    totalOhVolAll,
    missingClosingCount: missingClosing.length,
    incompleteCount: incompleteOrEmpty.length,
    deliveringGantunganCount: deliveringGantungan.length,
    onholdGantunganCount: onholdGantungan.length,
    manualHubCount,
    hubRows,
  });

  let autoArchive: {
    skipped?: boolean;
    totalArchived?: number;
    archivedSheets?: number;
    cutoffDate?: string;
    error?: string;
  } | null = null;

  if (!options?.dryRun) {
    // Kirim gambar report summary terlebih dahulu, lalu diikuti text caption detailnya
    await sendSeaTalkImageMessage(webhookUrl, summaryImage.base64);
    await sendSeaTalkTextMessage(webhookUrl, messageText);
    if (!options?.force) {
      await setSetting({
        key: LAST_SUMMARY_KEY,
        value: targetDate,
        updatedBy: "cron-summary-0005",
      });
    }

    // Jalankan auto arsip harian (> 2 bulan) tepat setelah Daily Summary 00:05 WIB selesai
    try {
      const archiveRes = await runAutoArchiveOldRows({ months: 2 });
      autoArchive = {
        skipped: archiveRes.skipped,
        totalArchived: archiveRes.totalArchived,
        archivedSheets: archiveRes.archivedSheets,
        cutoffDate: archiveRes.cutoffDate,
      };
    } catch (archiveErr) {
      console.error("Auto archive on daily summary failed:", archiveErr);
      autoArchive = {
        error:
          archiveErr instanceof Error
            ? archiveErr.message
            : "Auto archive gagal",
      };
    }
  }

  return {
    skipped: false,
    targetDate,
    totalHubs: allHubs.length,
    closedCount,
    prodFilledCount,
    missingClosingCount: missingClosing.length,
    incompleteCount: incompleteOrEmpty.length,
    deliveringGantunganCount: deliveringGantungan.length,
    onholdGantunganCount: onholdGantungan.length,
    mentionedCount: mentionList.length,
    imageSent: !options?.dryRun,
    ...(autoArchive ? { autoArchive } : {}),
    preview: messageText,
    ...(options?.dryRun
      ? { previewImageDataUrl: `data:image/png;base64,${summaryImage.base64}` }
      : {}),
  };
}

const CUTOFF_SUMMARY_SCHEDULE: Record<
  "C1" | "C2",
  { jobLabel: string; start: string; end: string; key: string; updatedBy: string }
> = {
  C1: {
    jobLabel: "Summary Cutoff 1 (10:05)",
    start: "10:00",
    end: "12:00",
    key: "seatalk_last_cutoff_summary_c1_ymd",
    updatedBy: "cron-cutoff-summary-1005",
  },
  C2: {
    jobLabel: "Summary Cutoff 2 (15:05)",
    start: "15:00",
    end: "18:00",
    key: "seatalk_last_cutoff_summary_c2_ymd",
    updatedBy: "cron-cutoff-summary-1505",
  },
};

export function detectCutoffSummarySlot(now: Date = new Date()): "C1" | "C2" | null {
  const { elapsedSec } = getWibClockInfo(now);
  if (elapsedSec >= 10 * 3600 && elapsedSec < 12 * 3600) return "C1";
  if (elapsedSec >= 15 * 3600 && elapsedSec < 18 * 3600) return "C2";
  return null;
}

/**
 * Job 5 (10:05 C1 & 15:05 C2 WIB): Summary seluruh Hub setelah jendela Cutoff 1 / Cutoff 2 berakhir.
 */
export async function runCutoffSummaryJob(options?: {
  cutoff?: "C1" | "C2";
  force?: boolean;
  dryRun?: boolean;
}) {
  const targetDate = todayWIB();
  const cutoff = options?.cutoff ?? detectCutoffSummarySlot();
  if (!cutoff) {
    return {
      skipped: true,
      reason:
        "Di luar jendela Summary Cutoff (10:00–12:00 untuk Cutoff 1, 15:00–18:00 untuk Cutoff 2).",
      targetDate,
    };
  }
  const cfg = CUTOFF_SUMMARY_SCHEDULE[cutoff];
  const label = CUTOFF_CONFIG[cutoff].label;

  const windowCheck = checkWibCronWindow(options, cfg.jobLabel, cfg.start, cfg.end);
  if (!windowCheck.allowed) {
    return {
      skipped: true,
      cutoff,
      reason: windowCheck.reason,
      currentWIB: windowCheck.currentWIB,
      targetDate,
    };
  }

  if (!options?.force && !options?.dryRun) {
    const lastSent = await getSetting(cfg.key, { skipCache: true });
    if (lastSent?.value === targetDate) {
      return {
        skipped: true,
        cutoff,
        reason: `Summary ${label} untuk tanggal ${targetDate} sudah pernah dikirim.`,
        targetDate,
      };
    }
  }

  const webhookUrl = await getSeaTalkWebhookUrl({ skipCache: true });
  if (!webhookUrl && !options?.dryRun) {
    throw new Error("Webhook SeaTalk belum dikonfigurasi di menu Settings.");
  }

  invalidateSheetCache(DATA_CUTOFF_SHEET);
  const [batch, allHubs, picByHub] = await Promise.all([
    batchGetSheetData([DATA_CUTOFF_SHEET]),
    getAllHubs(),
    buildHubPicMap(),
  ]);

  const byHub = keepLatestRowsByHub(
    (batch.get(DATA_CUTOFF_SHEET) || [])
      .slice(1)
      .filter(
        (r) =>
          r &&
          r.length >= 3 &&
          normalizeToYMD(r[0]) === targetDate &&
          r[1]?.toUpperCase().trim() === cutoff
      )
      .map(rowToCutoffClosingData)
  );

  let closedCount = 0;
  let totalVolumeAll = 0;
  let totalDeliveredAll = 0;
  let totalBacklogAll = 0;
  let totalExpediteAll = 0;
  let totalDeliveringAll = 0;
  let totalOhVolAll = 0;
  let manualHubCount = 0;

  const hubRows: DailySummaryHubRow[] = [];
  const missing: { hub: string; picText: string }[] = [];
  const incomplete: { hub: string; picText: string; count: number }[] = [];
  const delivering: { hub: string; picText: string; count: number }[] = [];
  const onhold: { hub: string; picText: string; vol: number }[] = [];

  for (const hubName of allHubs) {
    const key = hubName.toLowerCase().trim();
    const row = byHub.get(key);
    const picText = formatPicMentions(picByHub.get(key));

    if (!row || !row.submitted_at) {
      missing.push({ hub: hubName, picText });
      hubRows.push({
        hub: hubName,
        closingStatus: "Belum",
        missingCols: 0,
        hasProd: false,
        volume: 0,
        delivered: 0,
        delivering: 0,
        ohVol: 0,
        backlog: 0,
        expedite: 0,
      });
      continue;
    }

    closedCount++;
    if ((row.manual_fields?.length || 0) > 0) manualHubCount++;

    const vol = computeTotalVolume(row) || 0;
    totalVolumeAll += vol;
    totalDeliveredAll += row.fleet_delivered || 0;
    totalBacklogAll += row.backlog_total || 0;
    totalExpediteAll += row.total_expedite || 0;
    totalDeliveringAll += row.fleet_delivering || 0;
    totalOhVolAll += row.fleet_oh_volume || 0;

    const anomalies = detectAnomalies(row, undefined, cutoff);
    if (anomalies.length > 0) incomplete.push({ hub: hubName, picText, count: anomalies.length });
    if ((row.fleet_delivering || 0) > 0)
      delivering.push({ hub: hubName, picText, count: row.fleet_delivering || 0 });
    if ((row.fleet_oh_volume || 0) > 0)
      onhold.push({ hub: hubName, picText, vol: row.fleet_oh_volume || 0 });

    hubRows.push({
      hub: hubName,
      closingStatus: anomalies.length > 0 ? "Kurang" : "OK",
      missingCols: anomalies.length,
      hasProd: false,
      volume: vol,
      delivered: row.fleet_delivered || 0,
      delivering: row.fleet_delivering || 0,
      ohVol: row.fleet_oh_volume || 0,
      backlog: row.backlog_total || 0,
      expedite: row.total_expedite || 0,
    });
  }

  hubRows.sort((a, b) => a.hub.localeCompare(b.hub, "id"));
  missing.sort((a, b) => a.hub.localeCompare(b.hub, "id"));

  const backlogPctAll =
    totalVolumeAll > 0 ? ((totalBacklogAll / totalVolumeAll) * 100).toFixed(1) : "0.0";

  const text = [
    `📊 SUMMARY ${label.toUpperCase()} (${CUTOFF_CONFIG[cutoff].badgeLabel}) — JTT08`,
    `Tanggal: ${formatDate(targetDate)}`,
    `Status Submit: ${closedCount}/${allHubs.length} Hub sudah submit ${label}`,
    `Total: Vol ${formatNumber(totalVolumeAll)} | Delvd ${formatNumber(totalDeliveredAll)} | Delvg ${formatNumber(totalDeliveringAll)} | OH ${formatNumber(totalOhVolAll)} | Backlog ${formatNumber(totalBacklogAll)} (${backlogPctAll}%) | Expedite ${formatNumber(totalExpediteAll)}`,
    "",
    `❌ BELUM SUBMIT ${label.toUpperCase()} (${missing.length} Hub):`,
    ...(missing.length > 0
      ? missing.map((h, i) => `${i + 1}. ${h.hub}${h.picText}`)
      : ["- Semua Hub sudah submit -"]),
  ].join("\n");

  const image = await generateDailySummaryImageBase64({
    cutoff,
    targetDate,
    totalHubs: allHubs.length,
    closedCount,
    prodFilledCount: 0,
    totalVolumeAll,
    totalDeliveredAll,
    totalBacklogAll,
    backlogPctAll,
    totalExpediteAll,
    totalDeliveringAll,
    totalOhVolAll,
    missingClosingCount: missing.length,
    incompleteCount: incomplete.length,
    deliveringGantunganCount: delivering.length,
    onholdGantunganCount: onhold.length,
    manualHubCount,
    hubRows,
  });

  if (!options?.dryRun) {
    if (!options?.force) {
      await setSetting({ key: cfg.key, value: targetDate, updatedBy: cfg.updatedBy });
    }
    try {
      await sendSeaTalkImageMessage(webhookUrl, image.base64);
      await sendSeaTalkTextMessage(webhookUrl, text);
    } catch (err) {
      if (!options?.force) {
        await setSetting({ key: cfg.key, value: "", updatedBy: cfg.updatedBy }).catch(() => {});
      }
      throw err;
    }
  }

  return {
    skipped: false,
    cutoff,
    targetDate,
    totalHubs: allHubs.length,
    closedCount,
    missingCount: missing.length,
    imageSent: !options?.dryRun,
    preview: text,
    ...(options?.dryRun
      ? { previewImageDataUrl: `data:image/png;base64,${image.base64}` }
      : {}),
  };
}

function formatWibTime(rawTimestamp: string | undefined): string {
  if (!rawTimestamp) return "";
  const dt = parseTimestamp(rawTimestamp);
  if (!dt) return rawTimestamp;
  return (
    dt.toLocaleTimeString("id-ID", {
      timeZone: "Asia/Jakarta",
      hour: "2-digit",
      minute: "2-digit",
    }) + " WIB"
  );
}

const SOKO_CONFIRM_SCHEDULE: Record<
  CutoffSlot,
  { jobLabel: string; start: string; end: string; updatedBy: string }
> = {
  C1: {
    jobLabel: "Auto Confirm Soko Cutoff 1",
    start: "08:00",
    end: "10:00",
    updatedBy: "cron-soko-confirm-c1",
  },
  C2: {
    jobLabel: "Auto Confirm Soko Cutoff 2",
    start: "12:00",
    end: "15:00",
    updatedBy: "cron-soko-confirm-c2",
  },
  C3: {
    jobLabel: "Auto Confirm Soko Closing",
    start: "22:50",
    end: "23:58",
    updatedBy: "cron-soko-confirm-2319",
  },
};

/**
 * Helper terpusat untuk memvalidasi kelengkapan Closing / Cutoff + Productivity suatu Hub dan menyusun caption
 * Confirm (dipakai baik oleh tombol manual Confirm di Dashboard maupun Auto Confirm Soko).
 */
export async function prepareConfirmClosingForHub(params: {
  hubName: string;
  targetDate: string;
  confirmedByLabel: string;
  cutoff?: CutoffSlot;
  virtualClosingFallback?: ClosingData;
}) {
  const {
    hubName,
    targetDate,
    confirmedByLabel,
    cutoff = "C3",
    virtualClosingFallback,
  } = params;
  const targetKey = hubName.toLowerCase().trim();
  const isIntraday = cutoff !== "C3";

  invalidateSheetCache(DATA_CLOSING_SHEET);
  invalidateSheetCache(DATA_CUTOFF_SHEET);

  const [batchSheets, allHubs, prodMap] = await Promise.all([
    batchGetSheetData([DATA_CLOSING_SHEET, DATA_CUTOFF_SHEET]),
    getAllHubs(),
    isIntraday
      ? Promise.resolve(new Map<string, HubDailyProductivity>())
      : getDailyProductivityByHubs([hubName], targetDate).catch(
          () => new Map<string, HubDailyProductivity>()
        ),
  ]);

  const closingRowsRaw = batchSheets.get(DATA_CLOSING_SHEET) || [];
  const cutoffRowsRaw = batchSheets.get(DATA_CUTOFF_SHEET) || [];

  const latestClosingByHub = keepLatestRowsByHub(
    closingRowsRaw
      .slice(1)
      .filter((r) => r && r.length >= 2 && normalizeToYMD(r[0]) === targetDate)
      .map(rowToClosingData)
  );

  const cutoffParsed = cutoffRowsRaw
    .slice(1)
    .filter((r) => r && r.length >= 3 && normalizeToYMD(r[0]) === targetDate)
    .map(rowToCutoffClosingData);

  const latestC1ByHub = keepLatestRowsByHub(
    cutoffParsed.filter((r) => r.cutoff_slot === "C1")
  );
  const latestC2ByHub = keepLatestRowsByHub(
    cutoffParsed.filter((r) => r.cutoff_slot === "C2")
  );

  const latestByHub = new Map<string, ClosingData>(
    cutoff === "C1"
      ? latestC1ByHub
      : cutoff === "C2"
      ? latestC2ByHub
      : latestClosingByHub
  );

  if (virtualClosingFallback) {
    latestByHub.set(targetKey, virtualClosingFallback);
    if (cutoff === "C1") latestC1ByHub.set(targetKey, virtualClosingFallback);
    if (cutoff === "C2") latestC2ByHub.set(targetKey, virtualClosingFallback);
    if (cutoff === "C3") latestClosingByHub.set(targetKey, virtualClosingFallback);
  }

  const hubNamesByKey = new Map<string, string>();
  for (const h of allHubs) {
    const k = h.toLowerCase().trim();
    if (k && !hubNamesByKey.has(k)) hubNamesByKey.set(k, h.trim());
  }
  for (const [k, row] of latestByHub.entries()) {
    if (!hubNamesByKey.has(k)) hubNamesByKey.set(k, row.nama_hub.trim());
  }

  const hubDisplayName = hubNamesByKey.get(targetKey) || hubName;
  const activeClosing = latestByHub.get(targetKey);
  const activeProd = prodMap.get(targetKey);

  const totalVolume = activeClosing ? computeTotalVolume(activeClosing) : null;

  const backlogPct =
    totalVolume &&
    totalVolume > 0 &&
    activeClosing?.backlog_total !== null &&
    activeClosing?.backlog_total !== undefined
      ? Math.round((activeClosing.backlog_total / totalVolume) * 1000) / 10
      : null;

  const snapshots: Partial<Record<CutoffSlot, CutoffSnapshotSummary>> = {};
  const snap1 = latestC1ByHub.get(targetKey);
  const snap2 = latestC2ByHub.get(targetKey);
  const snap3 = latestClosingByHub.get(targetKey);
  if (snap1) snapshots.C1 = toCutoffSnapshot(snap1, "C1");
  if (snap2) snapshots.C2 = toCutoffSnapshot(snap2, "C2");
  if (snap3) snapshots.C3 = toCutoffSnapshot(snap3, "C3");

  const combinedRow: ClosingData = {
    tanggal: targetDate,
    cutoff_slot: cutoff,
    cutoff_snapshots: snapshots,
    nama_hub: activeClosing?.nama_hub || hubDisplayName,
    in_hub_transported: activeClosing?.in_hub_transported ?? null,
    in_hub_received: activeClosing?.in_hub_received ?? null,
    in_hub_assigning: activeClosing?.in_hub_assigning ?? null,
    in_hub_assigned: activeClosing?.in_hub_assigned ?? null,
    fleet_delivering: activeClosing?.fleet_delivering ?? null,
    fleet_delivered: activeClosing?.fleet_delivered ?? null,
    fleet_oh_volume: activeClosing?.fleet_oh_volume ?? null,
    fleet_oh_total: activeClosing?.fleet_oh_total ?? null,
    dedicated_actual_2wh: activeClosing?.dedicated_actual_2wh ?? null,
    kurir_plus_actual_2wh: activeClosing?.kurir_plus_actual_2wh ?? null,
    dedicated_actual_4wh: activeClosing?.dedicated_actual_4wh ?? null,
    mitra_actual_2wh: activeClosing?.mitra_actual_2wh ?? null,
    mitra_actual_4wh: activeClosing?.mitra_actual_4wh ?? null,
    backlog_total: activeClosing?.backlog_total ?? null,
    total_expedite: activeClosing?.total_expedite ?? null,
    parcel_sweeper_total: activeClosing?.parcel_sweeper_total ?? null,
    parcel_sweeper_scanned_pct: activeClosing?.parcel_sweeper_scanned_pct ?? null,
    submitted_at: activeClosing?.submitted_at || "",
    submitted_by: activeClosing?.submitted_by || "",
    manual_fields: activeClosing?.manual_fields || [],
    total_volume: totalVolume,
    backlog_pct: backlogPct,
    prod_2w_dedicated: activeProd?.prod_2w_dedicated ?? null,
    prod_2w_kurir_plus: activeProd?.prod_2w_kurir_plus ?? null,
    prod_4w_dedicated: activeProd?.prod_4w_dedicated ?? null,
    prod_2w_mitra: activeProd?.prod_2w_mitra ?? null,
    prod_4w_mitra: activeProd?.prod_4w_mitra ?? null,
    target_2w_dedicated: activeProd?.target_2w_dedicated ?? null,
    target_2w_kurir_plus: activeProd?.target_2w_kurir_plus ?? null,
    target_4w_dedicated: activeProd?.target_4w_dedicated ?? null,
    target_2w_mitra: activeProd?.target_2w_mitra ?? null,
    target_4w_mitra: activeProd?.target_4w_mitra ?? null,
  };

  const completeness = evaluateReportCompleteness(combinedRow, cutoff);

  const submittedList: { name: string; time: string }[] = [];
  const missingList: string[] = [];

  for (const [key, displayHub] of hubNamesByKey.entries()) {
    const closing = latestByHub.get(key);
    if (closing && closing.submitted_at) {
      submittedList.push({
        name: closing.nama_hub || displayHub,
        time: formatWibTime(closing.submitted_at),
      });
    } else {
      missingList.push(displayHub);
    }
  }

  submittedList.sort((a, b) => a.name.localeCompare(b.name, "id"));
  missingList.sort((a, b) => a.localeCompare(b, "id"));

  const slotTitle = isIntraday
    ? `📊 CONFIRM ${CUTOFF_CONFIG[cutoff].label.toUpperCase()} (${CUTOFF_CONFIG[cutoff].badgeLabel}) — JTT08`
    : `📊 CONFIRM CLOSING REPORT — JTT08`;
  const doneVerb = isIntraday ? "Sudah Submit" : "Sudah Closing";
  const pendingVerb = isIntraday ? "Belum Submit" : "Belum Closing";

  const lines: string[] = [
    slotTitle,
    `Tanggal: ${formatDate(targetDate)}`,
    `Dikonfirmasi oleh: ${confirmedByLabel} (${hubDisplayName})`,
    `Ringkasan: ${submittedList.length}/${hubNamesByKey.size} Hub ${doneVerb} • ${missingList.length} ${pendingVerb}`,
    "",
    `✅ ${doneVerb.toUpperCase()} (${submittedList.length} Hub):`,
    ...(submittedList.length > 0
      ? submittedList.map(
          (h, idx) => `${idx + 1}. ${h.name}${h.time ? ` (${h.time})` : ""}`
        )
      : [`- Belum ada Hub yang ${doneVerb.toLowerCase()} -`]),
    "",
    `⏳ ${pendingVerb.toUpperCase()} (${missingList.length} Hub):`,
    ...(missingList.length > 0
      ? missingList.map((name, idx) => `${idx + 1}. ${name}`)
      : [`- Semua Hub ${doneVerb.toLowerCase()}! -`]),
  ];

  return {
    hubDisplayName,
    combinedRow,
    completeness,
    caption: lines.join("\n"),
    submittedCount: submittedList.length,
    missingCount: missingList.length,
    totalHubs: hubNamesByKey.size,
  };
}

/**
 * Job 4 (08:05 C1, 12:30 C2, & 23:19 C3 WIB): Auto Confirm khusus Soko Hub hari ini (Hari H).
 * Untuk Cutoff 1 & 2 juga melakukan fallback auto-fill DATA_CUTOFF bila data upload hari ini baru tersimpan di DATA_CLOSING.
 */
export async function runAutoConfirmSokoJob(options?: {
  cutoff?: CutoffSlot;
  force?: boolean;
  dryRun?: boolean;
}) {
  const targetDate = todayWIB();
  const cutoff: CutoffSlot = options?.cutoff ?? detectSokoAutoConfirmSlot();
  const cfg = SOKO_CONFIRM_SCHEDULE[cutoff];
  const settingKey = getLastSokoConfirmSettingKey(cutoff);

  const windowCheck = checkWibCronWindow(
    options,
    cfg.jobLabel,
    cfg.start,
    cfg.end
  );
  if (!windowCheck.allowed) {
    return {
      skipped: true,
      cutoff,
      reason: windowCheck.reason,
      currentWIB: windowCheck.currentWIB,
      targetDate,
      hub: AUTO_CONFIRM_SOKO_HUB,
    };
  }

  const lockKey = `${targetDate}:${cutoff}`;
  if (!options?.dryRun && inFlightSokoConfirmKeys.has(lockKey)) {
    return {
      skipped: true,
      cutoff,
      reason: `Auto Confirm ${CUTOFF_CONFIG[cutoff].label} Soko Hub sedang diproses oleh request lain.`,
      targetDate,
      hub: AUTO_CONFIRM_SOKO_HUB,
    };
  }

  if (!options?.dryRun) {
    inFlightSokoConfirmKeys.add(lockKey);
  }

  try {
    let previousSentValue = "";
    if (!options?.force && !options?.dryRun) {
      const lastSent = await getSetting(settingKey, { skipCache: true });
      previousSentValue = lastSent?.value || "";
      if (previousSentValue === targetDate) {
        return {
          skipped: true,
          cutoff,
          reason: `Auto Confirm ${CUTOFF_CONFIG[cutoff].label} Soko Hub untuk tanggal ${targetDate} sudah pernah dikirim.`,
          targetDate,
          hub: AUTO_CONFIRM_SOKO_HUB,
        };
      }
    }

    const webhookUrl = await getSeaTalkWebhookUrl({ skipCache: true });
    if (!webhookUrl && !options?.dryRun) {
      throw new Error("Webhook SeaTalk belum dikonfigurasi di menu Settings.");
    }

    let autoFilledCutoff = false;
    let virtualClosingFallback: ClosingData | undefined;

    if (cutoff === "C1" || cutoff === "C2") {
      invalidateSheetCache(DATA_CLOSING_SHEET);
      invalidateSheetCache(DATA_CUTOFF_SHEET);
      const batch = await batchGetSheetData([DATA_CLOSING_SHEET, DATA_CUTOFF_SHEET]);
      const closingRowsRaw = batch.get(DATA_CLOSING_SHEET) || [];
      const cutoffRowsRaw = batch.get(DATA_CUTOFF_SHEET) || [];
      const sokoKey = AUTO_CONFIRM_SOKO_HUB.toLowerCase().trim();

      const sokoClosingToday = keepLatestRowsByHub(
        closingRowsRaw
          .slice(1)
          .filter((r) => r && r.length >= 2 && normalizeToYMD(r[0]) === targetDate)
          .map(rowToClosingData)
      ).get(sokoKey);

      const sokoCutoffToday = keepLatestRowsByHub(
        cutoffRowsRaw
          .slice(1)
          .filter(
            (r) =>
              r &&
              r.length >= 3 &&
              normalizeToYMD(r[0]) === targetDate &&
              r[1]?.toUpperCase().trim() === cutoff
          )
          .map(rowToCutoffClosingData)
      ).get(sokoKey);

      if (
        sokoClosingToday &&
        detectAnomalies(sokoClosingToday, undefined, cutoff).length === 0
      ) {
        const closingTs = parseTimestamp(sokoClosingToday.submitted_at)?.getTime() ?? 0;
        const cutoffTs = sokoCutoffToday
          ? parseTimestamp(sokoCutoffToday.submitted_at)?.getTime() ?? 0
          : -1;

        if (!sokoCutoffToday || closingTs > cutoffTs) {
          if (options?.dryRun) {
            virtualClosingFallback = {
              ...sokoClosingToday,
              cutoff_slot: cutoff,
              submitted_by: OWNER_ADMIN_EMAIL,
            };
          } else {
            await upsertCutoffReportRow({
              data: sokoClosingToday,
              cutoff,
              submittedBy: OWNER_ADMIN_EMAIL,
            });
            autoFilledCutoff = true;
          }
        }
      }
    }

    const prepared = await prepareConfirmClosingForHub({
      hubName: AUTO_CONFIRM_SOKO_HUB,
      targetDate,
      confirmedByLabel: OWNER_ADMIN_EMAIL,
      cutoff,
      virtualClosingFallback,
    });

    const hubImage = await generateHubConfirmImageBase64(
      prepared.combinedRow,
      cutoff
    );

    if (!prepared.completeness.isComplete) {
      return {
        skipped: false,
        blocked: true,
        cutoff,
        autoFilledCutoff,
        targetDate,
        hub: prepared.hubDisplayName,
        issues: prepared.completeness.issues,
        submittedCount: prepared.submittedCount,
        missingCount: prepared.missingCount,
        totalHubs: prepared.totalHubs,
        imageSent: false,
        preview: prepared.caption,
        ...(options?.dryRun
          ? { previewImageDataUrl: `data:image/png;base64,${hubImage.base64}` }
          : {}),
      };
    }

    if (!options?.dryRun) {
      if (!options?.force) {
        await setSetting({
          key: settingKey,
          value: targetDate,
          updatedBy: cfg.updatedBy,
        });
      }
      try {
        await sendSeaTalkImageMessage(webhookUrl, hubImage.base64);
        await sendSeaTalkTextMessage(webhookUrl, prepared.caption);
      } catch (sendErr) {
        if (!options?.force) {
          await setSetting({
            key: settingKey,
            value: previousSentValue,
            updatedBy: cfg.updatedBy,
          }).catch(() => {});
        }
        throw sendErr;
      }
    }

    return {
      skipped: false,
      blocked: false,
      cutoff,
      autoFilledCutoff,
      targetDate,
      hub: prepared.hubDisplayName,
      submittedCount: prepared.submittedCount,
      missingCount: prepared.missingCount,
      totalHubs: prepared.totalHubs,
      imageSent: !options?.dryRun,
      preview: prepared.caption,
      ...(options?.dryRun
        ? { previewImageDataUrl: `data:image/png;base64,${hubImage.base64}` }
        : {}),
    };
  } finally {
    if (!options?.dryRun) {
      inFlightSokoConfirmKeys.delete(lockKey);
    }
  }
}
