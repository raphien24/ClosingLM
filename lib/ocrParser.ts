import type { ClosingData } from "@/types/closing";
import { format } from "date-fns";

// ── Parse angka dari string OCR ───────────────────────────────
// Handle semua format: 9.229 / 9,229 / 9229 / 1.460 / 84,3%
export function parseNumber(raw: string | null | undefined): number | null {
  if (!raw || raw.trim() === "" || raw.trim() === "-") return null;
  let s = raw.trim().replace(/[%\s]/g, "");
  if (s.includes(".") && s.includes(",")) {
    // 1.234,56 → 1234.56 (format Eropa)
    s = s.replace(/\./g, "").replace(",", ".");
  } else if (s.includes(",")) {
    const parts = s.split(",");
    // "84,3" → desimal; "1,460" → ribuan
    s = parts[1]?.length <= 2 ? s.replace(",", ".") : s.replace(/,/g, "");
  } else if (s.includes(".")) {
    const parts = s.split(".");
    // "9.229" → ribuan (3 digit setelah titik); "9.2" → desimal
    if (parts[1]?.length > 2) s = s.replace(/\./g, "");
  }
  const n = parseFloat(s);
  return isNaN(n) ? null : n;
}

// ── Deteksi tanggal dari teks OCR / Copy FMS ────────────────
// Tanggal hanya dideteksi dan divalidasi dari halaman Parcel Sweeper:
// 1. "Tanggal: YYYY-MM-DD" (di halaman Parcel Sweeper)
// 2. Kode Parcel Sweeper Task ID: "PS20261106856489" → 2026-11-06
// Sedangkan halaman utama FMS (Ringkasan Hub / Operation Progress) diabaikan tanggalnya
// karena sering memiliki teks prediksi "Updated: 6 Nov 13:26 (Data dari 7 Nov...)".
export function detectDate(text: string): string | null {
  const dates = detectParcelSweeperDates(text);
  return dates[0] ?? null;
}

const STRONG_PARCEL_SWEEPER_RE =
  /__PS_CARD__|Parcel\s+Sweeper\s+(?:Task|View|Report)|Expected\s+Orders?\s+Scanned|\bTotal\b[\s\S]{0,60}\b(?:Unscanned|Unscammed)\b|\b(?:Unscanned|Unscammed)\b[\s\S]{0,60}\bScanned\b|\bPS20\d{6,}/i;

const DASHBOARD_PAGE_RE =
  /Operation\s+Progress|In\s+Hub\s+Status|Ringkasan\s+Hub|To\s*Expedit|Linehaul\s+Trip|LM\s+Hub\s+Aging|Fleet\s+Head\s+Counts|Fleet\s+Productivity/i;

/** Apakah teks berasal dari halaman Parcel Sweeper (perlu validasi tanggal wajib hari ini). */
export function isParcelSweeperPage(text: string): boolean {
  if (STRONG_PARCEL_SWEEPER_RE.test(text)) return true;
  // Jangan anggap menu sidebar kiri ("Parcel Sweeper Manage...") pada halaman Dashboard/Backlog/Expedite sebagai Parcel Sweeper
  if (DASHBOARD_PAGE_RE.test(text)) return false;
  return /\bParcel\s+Sweeper(?!\s+Manage)/i.test(text);
}

/**
 * Ekstrak tanggal khusus dari halaman Parcel Sweeper (untuk validasi wajib = hari ini).
 * Mengembalikan array kosong jika teks bukan berasal dari halaman Parcel Sweeper.
 */
export function detectParcelSweeperDates(text: string): string[] {
  if (!isParcelSweeperPage(text)) {
    return [];
  }

  // Abaikan watermark timestamp sistem (misal "spxexpress.com/2026-11-07 18:51:33" atau "ess.com/2026-11-11")
  const cleaned = text.replace(/\S*\/\d{4}-\d{2}-\d{2}(?:[ \t]+\d{2}:\d{2}:\d{2})?/gi, "");
  const found = new Set<string>();

  // 1. Format eksplisit "Tanggal: YYYY-MM-DD" atau "Date: YYYY-MM-DD"
  for (const m of cleaned.matchAll(/\b(?:Tanggal|Tgl|[DO]ate)\b\s*[:.;-]?\s*(20\d{2})[\/\-](0[1-9]|1[0-2])[\/\-](0[1-9]|[12]\d|3[01])\b/gi)) {
    found.add(`${m[1]}-${m[2]}-${m[3]}`);
  }

  // 2. Kode Parcel Sweeper Task ID: PSYYYYMMDD... (misal PS20261106856489)
  for (const m of cleaned.matchAll(/\bPS(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3,}\b/g)) {
    found.add(`${m[1]}-${m[2]}-${m[3]}`);
  }

  // 3. Format "DD MMM YYYY" (misal "8 Nov 2026") - nama bulan ID/EN
  const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", mei: "05", may: "05", jun: "06", jul: "07", agu: "08", aug: "08", sep: "09", okt: "10", oct: "10", nov: "11", des: "12", dec: "12" };
  for (const m of cleaned.matchAll(/\b(0?[1-9]|[12]\d|3[01])\s+([A-Za-z]{3,9})\.?\s+(20\d{2})\b/g)) {
    const mm = MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (mm) found.add(`${m[3]}-${mm}-${m[1].padStart(2, "0")}`);
  }

  // 4. Format "Tanggal/Date: DD/MM/YYYY" atau "DD-MM-YYYY"
  for (const m of cleaned.matchAll(/\b(?:Tanggal|Tgl|[DO]ate)\b\s*[:.;-]?\s*(0[1-9]|[12]\d|3[01])[\/\-](0[1-9]|1[0-2])[\/\-](20\d{2})\b/gi)) {
    found.add(`${m[3]}-${m[2]}-${m[1]}`);
  }
  return Array.from(found);
}

// ── Cari angka pertama setelah sebuah label ───────────────────
function after(text: string, label: string): number | null {
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Cari label lalu ambil angka pertama setelahnya (max 40 char)
  const m = text.match(new RegExp(esc + "[^\\d\\n]{0,40}?([\\d][\\d.,]*)", "i"));
  return m ? parseNumber(m[1]) : null;
}

// ── Cari baris yang mengandung label, return baris tersebut ──
function lineWith(text: string, label: string): string | null {
  const lines = text.split(/\r?\n/);
  const esc = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(esc, "i");
  return lines.find((l) => re.test(l)) ?? null;
}

// ── Ekstrak semua angka dari sebuah string ────────────────────
function allNumbers(s: string): number[] {
  return (s.match(/\d[\d.,]*/g) || [])
    .map(parseNumber)
    .filter((n): n is number => n !== null);
}

/** Angka rasio "X/Y": tanda "-" di FMS berarti kosong -> 0. */
const ratioNum = (n: string): number | null => (n.trim() === "-" ? 0 : parseNumber(n));

/** Nilai "-" di FMS berarti kosong -> hasil OCR = 0 (bila tidak ada angka). */
function dashToZero(segment: string, value: number | null): number | null {
  if (value !== null) return value;
  return /(^|[\s(])-(?=[\s)/%]|$)/.test(segment) ? 0 : null;
}

// ── Parse OCR text dari FMS "Operation Progress" ─────────────
//
// Layout tabel FMS yang diharapkan di OCR output:
//
// In Hub Status:
//   Transported   [Vol]  [Total]  [Selesai%]  → ambil Vol (kolom 1)
//   Received      [Vol]  [Total]  [Selesai%]  → ambil Vol (kolom 1)
//   Assigning     [Vol]  [Total]  [Selesai%]  → ambil Vol (kolom 1)
//   Assigned      [Vol]  [Total]  [Selesai%]  → ambil Vol (kolom 1)
//
// Fleet Status:
//   Delivering    [Vol]  [Total]  [Selesai%]  → ambil TOTAL (kolom 2)
//   Delivered     [Vol]  -        -(%)        → ambil Vol  (kolom 1), Total = "-"
//   On hold       [Vol]  [Total]  [X(Y%)]     → ambil TOTAL (kolom 2)
//
// Fleet Head Counts:
//   2WH   Dedicated X/Y   Kurir Plus X/Y   Mitra X/Y  → ambil X (angka pertama)
//   4WH   Dedicated X/Y   Kurir Plus X/Y   Mitra X/Y  → ambil X (angka pertama)
//
export function parseOcrText(rawText: string): {
  row: Partial<ClosingData>;
  tanggal_detected: string | null;
} {
  const text = rawText;
  const tanggal_detected = detectDate(text);

  // Deteksi apakah halaman ini adalah halaman khusus "Parcel Sweeper"
  // (di halaman Parcel Sweeper, tabel resi memiliki kata "Received", "BackLog", "OnHold", "Expedite Tag"
  //  yang TIDAK BOLEH salah masuk ke In Hub Status / Backlog / Expedite!)
  const isParcelSweeper =
    isParcelSweeperPage(text) &&
    !DASHBOARD_PAGE_RE.test(text);

  // ── Parcel Sweeper ───────────────────────────────────────
  const { parcel_sweeper_total, parcel_sweeper_scanned_pct } = extractParcelSweeper(text);

  if (isParcelSweeper) {
    return {
      row: {
        parcel_sweeper_total,
        parcel_sweeper_scanned_pct,
      },
      tanggal_detected,
    };
  }

  // ── In Hub Status ────────────────────────────────────────
  // Ambil kolom Volume (angka pertama di baris tersebut), toleran terhadap typo OCR umum
  const in_hub_transported = extractInHubVolume(text, /\b(?:[TI]ransp[o0]rt(?:ed)?|Iranspored)\b/i);
  const in_hub_received    = extractInHubVolume(text, /\bR[eo][ce][aeiu]{1,3}[tv]?[ea]?d\b/i);
  const in_hub_assigning   = extractInHubVolume(text, /\bA[sS][a-z]{2,5}[gn]g\b/i);
  const in_hub_assigned    = extractInHubVolume(text, /\bA[sm]{1,2}[a-z]{1,4}n[aeo]?d\b/i);

  // ── Fleet Status ─────────────────────────────────────────
  const fleet_delivering = extractFleetDelivering(text);
  const fleet_delivered  = extractFleetDelivered(text);
  const { oh_volume, oh_total } = extractOnHold(text);

  // ── Fleet Head Counts (2WH dan 4WH) ──────────────────────
  const fleetCounts = extractFleetHeadCounts(text);

  // ── Backlog (Ringkasan Hub) ───────────────────────────────
  // Hanya ambil angka total Backlog (dari jumlah tabel Aging saat Ctrl+A atau tengah donut saat OCR)
  const { backlog_total } = extractBacklog(text);

  // ── Expedite (Ringkasan Hub) ─────────────────────────────
  // Hanya ambil angka Total Expedite (di tengah donut "To Expedite")
  const { total_expedite } = extractExpedite(text);

  const row: Partial<ClosingData> = {
    in_hub_transported,
    in_hub_received,
    in_hub_assigning,
    in_hub_assigned,
    fleet_delivering,
    fleet_delivered,
    fleet_oh_volume:        oh_volume,
    fleet_oh_total:         oh_total,
    dedicated_actual_2wh:   fleetCounts.dedicated_2wh,
    kurir_plus_actual_2wh:  fleetCounts.kurir_plus_2wh,
    dedicated_actual_4wh:   fleetCounts.dedicated_4wh,
    mitra_actual_2wh:       fleetCounts.mitra_2wh,
    mitra_actual_4wh:       fleetCounts.mitra_4wh,
    backlog_total,
    total_expedite,
    parcel_sweeper_total,
    parcel_sweeper_scanned_pct,
  };

  return { row, tanggal_detected };
}

// ── Helpers ───────────────────────────────────────────────────

// Toleran terhadap variasi OCR: On-hold, On hold, Onhold, On-hoid, On-hokd, On-holkd, On hod, an hod, Onnoid, Onrhod, Qn-hold, Onhole, Cn-hold, On–hold
const ON_HOLD_LABEL_RE =
  /\b(?:[oq0c]n[\s\-–—_.r]*[hb][o0c][il1tk]{0,2}(?:d|cl)|[oq0]nh[o0][il1]e|an[\s\-–—_]+h[o0]l?d)\b/i;

/**
 * In Hub Status: cari baris label, ambil angka pertama (= kolom Volume)
 * Format baris: "Transported   2   9.229   9.227(100%) ---"
 * Atau di teks copy-paste FMS, label bisa berdiri sendiri di satu baris dan angka di baris berikutnya.
 */
function extractInHubVolume(text: string, label: string | RegExp): number | null {
  const lines = text.split(/\r?\n/);
  const re =
    typeof label === "string"
      ? new RegExp(`\\b${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i")
      : label;

  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    let after = afterLabelOnLine(lines[i], re);
    // Jangan ikutkan kolom kanan "Fleet status" bila OCR membaca In Hub & Fleet Status sejajar
    const rightCut = after.search(new RegExp(`\\b(?:Fleet\\s+stat|Delivering|Delivered)|${ON_HOLD_LABEL_RE.source}`, "i"));
    if (rightCut !== -1) after = after.slice(0, rightCut);
    // Jika kolom Volume (kolom ke-1) terbaca OCR sebagai "[]" / "()" sebelum angka Total (mis. "ASEgreng [] 323"), nilainya 0
    if (/^\s*(?:\[\s*\]|\(\s*\))(?:\s|$)/.test(after)) return 0;
    const sameLine = allNumbers(after);
    if (sameLine.length > 0) return sameLine[0];
    // Jika di baris yang sama tidak ada angka (misal copy-paste tabel vertikal), cek 1-2 baris berikutnya
    // tapi berhenti sebelum batas section (mis. "1 Fleet Head Counts") agar tidak menarik angka "1".
    const nextNums = allNumbers(collectFollowingLines(lines, i));
    if (nextNums.length > 0) return nextNums[0];
    // Nilai "-" di FMS = 0
    if (dashToZero(after, null) !== null) return 0;
  }
  return null;
}

const SECTION_BOUNDARY_RE = /Fleet\s+(?:Head|Prod)|Updated|Dedicated|Kurir|Mitra|Backlog|To\s+Expedite|Order/i;

function afterLabelOnLine(line: string, re: RegExp): string {
  const m = line.match(re);
  if (!m || m.index === undefined) return line;
  return line.slice(m.index + m[0].length);
}

function collectFollowingLines(lines: string[], startIdx: number, count = 2): string {
  const out: string[] = [];
  for (let i = startIdx + 1; i <= startIdx + count && i < lines.length; i++) {
    const l = lines[i] || "";
    if (SECTION_BOUNDARY_RE.test(l)) break;
    out.push(l);
  }
  return out.join(" ");
}

/**
 * Fleet Status Delivering: ambil kolom VOLUME (angka ke-1)
 * Format: "Delivering   0   4.448   4.448(100,0%)---"
 *          Vol=0, Total=4.448 → ambil Volume (angka pertama)
 */
function extractFleetDelivering(text: string): number | null {
  const lines = text.split(/\r?\n/);
  const re = /\bD[aeo]l{1,2}[il]?v[aeo]r?[a-z]{0,3}ng\b/i;
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    // Hindari "First Delivering Time", "Stuck at Delivering", "Delivering attempted" (termasuk typo OCR), atau jika diikuti kata (bukan kolom angka)
    if (/first|stuck|attempt|attemp|stte[mn]|penyelesai/i.test(lines[i])) continue;
    const afterLabel = afterLabelOnLine(lines[i], re);
    if (/^\s*[a-z]{4,}/i.test(afterLabel)) continue;
    if (/^\s*(?:\[\s*\]|\(\s*\))(?:\s|$)/.test(afterLabel)) return 0;
    let nums = allNumbers(afterLabel);
    if (!nums.length) {
      nums = allNumbers(collectFollowingLines(lines, i));
    }
    if (nums.length) return nums[0];
    // Nilai "-" di FMS = 0
    if (dashToZero(afterLabel, null) !== null) return 0;
  }
  return null;
}

/**
 * Fleet Delivered: ambil kolom VOLUME (angka ke-1) di tabel Fleet Status
 * karena kolom Total = "-"
 * Format: "Delivered   1.057   -   -(%)---"
 *          Vol=1.057, Total="-" → ambil Volume
 * Hindari salah cocok dengan "Total Delivered to Buyer" di bagian atas Ringkasan Hub!
 */
function extractFleetDelivered(text: string): number | null {
  const lines = text.split(/\r?\n/);
  const re = /\b(?:D[aeo]l[il]?v[aeo]r[ea]?d|Delvend|Dedvered)\b/i;
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i])) continue;
    // Skip kartu "Total Delivered to Buyer", "Delivered (%)", atau header "Delivered / Handed Over" di Fleet Productivity
    if (/buyer|total\s+delivered|delivered\s*\(|handed|h[ae]nd[ea]d/i.test(lines[i])) continue;
    const afterLabel = afterLabelOnLine(lines[i], re);
    if (/^\s*(?:\/\s*[a-z]+|[a-z]{4,})/i.test(afterLabel)) continue;
    if (/^\s*(?:\[\s*\]|\(\s*\))(?:\s|$)/.test(afterLabel)) return 0;
    let nums = allNumbers(afterLabel);
    if (!nums.length) {
      nums = allNumbers(collectFollowingLines(lines, i));
    }
    if (nums.length) return nums[0];
    if (dashToZero(afterLabel, null) !== null) return 0;
  }
  return null;
}

/**
 * On-hold: ambil kolom VOLUME (ke-1) dan TOTAL (ke-2)
 * Format: "On hold   12   13   1(7,7%)---"
 *          Vol=12, Total=13
 * Toleran terhadap salah baca OCR: "On hold", "Onhold", "0n hold", "On-hold"
 */
function extractOnHold(text: string): { oh_volume: number | null; oh_total: number | null } {
  const lines = text.split(/\r?\n/);

  // Angka Volume & Total pada tabel On-hold selalu bilangan bulat (bukan persentase seperti "63,7%").
  const stripPercentages = (s: string): string =>
    s.replace(/\d+(?:[.,]\d+)?\s*%/g, " ");

  // Ekstrak hanya bilangan bulat non-persen agar persentase (mis. "63,7%") tidak pernah terbaca sebagai Volume/Total.
  const allOnHoldInts = (s: string): number[] =>
    allNumbers(stripPercentages(s)).filter((num) => Number.isInteger(num));

  // Token sel kosong / simbol nol yang sering muncul saat angka "0" terpotong watermark/binerisasi.
  const ZERO_PLACEHOLDER_RE =
    /^\s*(?:\[\s*[+oOlLiI|]?\s*\]|\(\s*[+oOlLiI|]?\s*\)|\{\s*[+oOlLiI|]?\s*\}|[oO]|[-–—~.]+)\s*$/;
  const NOISY_BRACKET_CELL_RE = /^\s*[\[\(\{].*[\]\)\}]?\s*$/;

  const parseOnHoldCell = (cell: string): { value: number | null; noisy: boolean } => {
    const trimmed = cell.trim();
    if (ZERO_PLACEHOLDER_RE.test(trimmed)) {
      return { value: 0, noisy: false };
    }
    const cellNums = allOnHoldInts(trimmed);
    if (cellNums.length > 0) {
      return { value: cellNums[0], noisy: NOISY_BRACKET_CELL_RE.test(trimmed) };
    }
    return { value: dashToZero(trimmed, null), noisy: false };
  };

  // Perbaiki bila Volume/Total terlewat atau salah baca (mis. "[1]" / "[+]" / "03" vs "93(100,0%)"):
  // Dalam tabel FMS, On-hold Total >= On-hold Volume dan Total = Volume + Selesai.
  const finalizeOnHold = (
    vol: number | null,
    tot: number | null,
    doneText: string,
    volIsNoisy = false
  ): { oh_volume: number | null; oh_total: number | null } => {
    let fixedVol = vol !== null && Number.isInteger(vol) ? vol : null;
    let fixedTot = tot !== null && Number.isInteger(tot) ? tot : null;
    if (fixedTot === 0 && fixedVol === null) fixedVol = 0;

    // Ekstrak pola Selesai "done(pct%)" atau persentase saja jika angka done terpotong (mis. "G31100,0%)")
    const doneMatch = doneText.match(
      /(\d[\d.,]*|[Oo])\s*[\(\{\[]\s*(100(?:[.,]0+)?|\d{1,2}(?:[.,]\d+)?|[Oo])\s*%/
    );
    const done = doneMatch
      ? /^[Oo]$/.test(doneMatch[1])
        ? 0
        : parseNumber(doneMatch[1])
      : null;
    const pctRaw = doneMatch
      ? /^[Oo]$/.test(doneMatch[2])
        ? 0
        : parseFloat(doneMatch[2].replace(",", "."))
      : (() => {
          const pctOnly = doneText.match(/(100(?:[.,]0+)?|\d{1,2}(?:[.,]\d+)?)\s*%/);
          return pctOnly ? parseFloat(pctOnly[1].replace(",", ".")) : null;
        })();
    const pct = pctRaw !== null && !isNaN(pctRaw) ? pctRaw : null;

    // 1. Jika Total & Selesai valid dan persentasenya cocok, turunkan/koreksi Volume = Total - Selesai
    if (
      fixedTot !== null &&
      done !== null &&
      Number.isInteger(done) &&
      pct !== null &&
      fixedTot >= done &&
      (fixedTot === 0 || Math.abs((done / fixedTot) * 100 - pct) <= 1.5)
    ) {
      const derivedVol = fixedTot - done;
      if (
        fixedVol === null ||
        volIsNoisy ||
        fixedVol > fixedTot ||
        fixedVol + done !== fixedTot
      ) {
        fixedVol = derivedVol;
      }
    } else if (
      // Jika Selesai = 100,0% dan Total < 2000 (1 desimal 100,0% mustahil jika Volume >= 1), Volume pasti 0
      fixedTot !== null &&
      fixedTot > 0 &&
      fixedTot < 2000 &&
      pct !== null &&
      Math.abs(pct - 100) <= 0.05 &&
      (fixedVol === null || volIsNoisy || fixedVol > fixedTot)
    ) {
      fixedVol = 0;
    }

    // 2. Perbaiki bila Total kosong, terbaca < Volume, atau terbaca < Selesai (mis. "03" sementara Selesai "93{100,0%)")
    if (
      fixedVol !== null &&
      (fixedTot === null ||
        fixedTot < fixedVol ||
        (done !== null && Number.isInteger(done) && fixedTot < done))
    ) {
      if (done !== null && Number.isInteger(done) && pct !== null) {
        if (fixedVol + done > 0) {
          const calcPct = (done / (fixedVol + done)) * 100;
          if (Math.abs(calcPct - pct) <= 1.5) {
            return { oh_volume: fixedVol, oh_total: fixedVol + done };
          }
        } else if (fixedVol === 0 && done === 0 && pct === 0) {
          return { oh_volume: 0, oh_total: 0 };
        }
      }
      // Tolak nilai Total yang mustahil (< Volume) agar pass/crop lain dapat mengisi Total yang benar
      if (fixedTot !== null && fixedTot < fixedVol) {
        return { oh_volume: fixedVol, oh_total: null };
      }
    }
    return { oh_volume: fixedVol, oh_total: fixedTot };
  };

  const idx = lines.findIndex((l) => ON_HOLD_LABEL_RE.test(l));
  if (idx === -1) {
    // Fallback jika label "On-hold" gagal terbaca OCR (mis. terhalang watermark),
    // cari baris ke-3 tabel Fleet status tepat di bawah baris "Delivered" (format: Vol  Tot  Done(Pct%)).
    const delivRe = /\b(?:D[aeo]l[il]?v[aeo]r[ea]?d|Delvend|Dedvered)\b/i;
    const delivIdx = lines.findIndex(
      (l) => delivRe.test(l) && !/buyer|total\s+delivered|delivered\s*\(|handed|h[ae]nd[ea]d/i.test(l)
    );
    if (delivIdx !== -1) {
      for (let j = delivIdx + 1; j <= delivIdx + 3 && j < lines.length; j++) {
        let candidate = lines[j];
        if (SECTION_BOUNDARY_RE.test(candidate)) break;
        if (/^\s*(?:[TI]ransp|R[eo]c|A[sS][a-z]{2,5}[gn]g|A[sm]{1,2}[a-z]{1,4}n)/i.test(candidate)) {
          const pctEnd = candidate.search(/%\s*\)/);
          if (pctEnd === -1) continue;
          candidate = candidate.slice(pctEnd + 2);
        }
        const m = candidate.match(
          /(\d[\d.,]*)\s+(\d[\d.,]*)\s+(\d[\d.,]*|[Oo])\s*[\(\{\[]\s*(\d+(?:[.,]\d+)?|[Oo])\s*%/
        );
        if (m) {
          const vol = parseNumber(m[1]);
          const tot = parseNumber(m[2]);
          const done = /^[Oo]$/.test(m[3]) ? 0 : parseNumber(m[3]);
          const pct = /^[Oo]$/.test(m[4]) ? 0 : parseFloat(m[4].replace(",", "."));
          if (
            vol !== null &&
            Number.isInteger(vol) &&
            tot !== null &&
            Number.isInteger(tot) &&
            done !== null &&
            Number.isInteger(done) &&
            !isNaN(pct) &&
            tot >= vol &&
            (tot === 0 || Math.abs((done / tot) * 100 - pct) <= 1.5)
          ) {
            return { oh_volume: vol, oh_total: tot };
          }
        }
      }
    }
    return { oh_volume: null, oh_total: null };
  }

  const afterLabel = afterLabelOnLine(lines[idx], ON_HOLD_LABEL_RE);

  // Jika kolom dipisahkan >= 2 spasi (mis. "a   52   17.3%)" atau "103   113   10(8,8%)"), pertahankan posisi kolom Volume & Total
  const cells = afterLabel.trim().split(/\s{2,}/).filter(Boolean);
  if (cells.length >= 2) {
    // Jika sel ke-2 langsung berisi kolom Selesai ("0(0%)") karena kolom Total terlewat OCR, jangan anggap sebagai Total
    const secondIsDoneCol = /%|\(\s*(?:\d+|[Oo])\s*%?/.test(cells[1]);
    const volCell = parseOnHoldCell(cells[0]);
    const totCell = secondIsDoneCol ? { value: null, noisy: false } : parseOnHoldCell(cells[1]);
    const doneText = secondIsDoneCol
      ? cells.slice(1).join(" ")
      : cells.slice(2).join(" ");
    return finalizeOnHold(volCell.value, totCell.value, doneText, volCell.noisy);
  }

  // Normalkan token placeholder nol di awal baris (mis. "[+] 93 93(100,0%)" dengan spasi tunggal)
  const normalizedAfter = afterLabel.replace(
    /^\s*(?:\[\s*[+oOlLiI|]?\s*\]|\(\s*[+oOlLiI|]?\s*\)|\{\s*[+oOlLiI|]?\s*\})(?=\s|$)/,
    " 0 "
  );
  let nums = allOnHoldInts(normalizedAfter);
  let fullSegment = normalizedAfter;
  if (nums.length === 0 && afterLabel.trim() === "") {
    // Mode kolom vertikal: "Delivering / Delivered / On-hold" lalu "Volume / v1 / v2 / v3" lalu "Total / t1 / t2 / t3"
    let volHeader = -1;
    let totHeader = -1;
    for (let j = idx + 1; j < lines.length && j <= idx + 12; j++) {
      if (SECTION_BOUNDARY_RE.test(lines[j])) break;
      if (volHeader === -1 && /^\s*Volume\b/i.test(lines[j])) volHeader = j;
      else if (volHeader !== -1 && totHeader === -1 && /^\s*Total\b/i.test(lines[j])) {
        totHeader = j;
        break;
      }
    }
    if (volHeader !== -1 && totHeader !== -1) {
      const readCol3rd = (startLine: number, endLine: number): number | null => {
        const vals: (number | null)[] = [];
        for (let k = startLine + 1; k < endLine && vals.length < 3; k++) {
          const t = lines[k].trim();
          if (!t) continue;
          if (/^\s*(?:Selesai|Done|Completed)\b/i.test(t) || SECTION_BOUNDARY_RE.test(t)) break;
          const n = allOnHoldInts(t);
          if (n.length > 0) vals.push(n[0]);
          else if (ZERO_PLACEHOLDER_RE.test(t)) vals.push(0);
        }
        return vals.length >= 3 ? vals[2] : null;
      };
      const colVol = readCol3rd(volHeader, totHeader);
      const colTot = readCol3rd(totHeader, Math.min(lines.length, totHeader + 6));
      if (colVol !== null) {
        return finalizeOnHold(colVol, colTot, lines.slice(totHeader, totHeader + 10).join(" "));
      }
    }
  }
  if (nums.length < 2 && !/%/.test(normalizedAfter)) {
    const onHoldStopRe =
      /Fleet\s+(?:Head|Prod|stat)|Updated|Dedicated|Kurir|Mitra|Backlog|To\s+Expedite|Order|Delivering|Delivered|Volume|Total|Selesai|Completed|Completion|Penyelesaian|Clear\s+Floor|To\s+Deliver|To\s+Handover|Today|Transported|Received|Assigning|Assigned/i;
    const extraParts: string[] = [];
    for (let k = idx + 1; k <= idx + 2 && k < lines.length; k++) {
      const l = lines[k] || "";
      if (onHoldStopRe.test(l)) break;
      extraParts.push(l);
    }
    const extra = extraParts.join(" ").trim();
    if (extra) {
      fullSegment = `${normalizedAfter} ${extra}`;
      nums = allOnHoldInts(fullSegment);
    }
  }
  return finalizeOnHold(
    dashToZero(normalizedAfter, nums[0] ?? null),  // Volume (kiri)
    dashToZero(normalizedAfter, nums[1] ?? null),  // Total (kanan, jangan salin Volume bila Total belum terbaca)
    fullSegment
  );
}

/**
 * Fleet Head Counts — ekstrak angka pertama dari pola "X/Y" atau "-/-" (= 0).
 *
 * Mendukung 3 layout:
 * 1. Side-by-side OCR (Fleet Head Counts berdampingan dengan Fleet Productivity di kanan)
 * 2. Column-by-column OCR (Dedicated -> Kurir Plus -> Mitra tersusun vertikal)
 * 3. Copy-paste FMS / baris tabel ("2WH  17/17  9/9  23/23" atau "-/-  -/-  -/-")
 *
 * Jika section Fleet Head Counts terbaca bernilai "-/-" / kosong ("Attendance Rate -%"
 * tanpa rasio angka), seluruh 5 field diisi 0.
 */
function extractFleetHeadCounts(text: string): {
  dedicated_2wh:  number | null;
  kurir_plus_2wh: number | null;
  mitra_2wh:      number | null;
  dedicated_4wh:  number | null;
  mitra_4wh:      number | null;
} {
  const result = {
    dedicated_2wh:  null as number | null,
    kurir_plus_2wh: null as number | null,
    mitra_2wh:      null as number | null,
    dedicated_4wh:  null as number | null,
    mitra_4wh:      null as number | null,
  };

  // Isolasi section Fleet Head Counts (tangani kasus berdampingan dengan Fleet Productivity & typo OCR "Fleot"/"Productlvity")
  const FHC_HEADING_RE = /F[il1][aeo]{1,3}[rt]\s+H[aeo]{2,3}[ad]\s+C[o0][au][nr][tl]s?/i;
  const PROD_TITLE_RE =
    /(?:\b\d\s+)?F[il1][aeo]{1,3}[rt1l]\s+P[a-z0-9]{0,3}[o0a][a-z]{0,2}[cd][auv]?[ce]?t[a-z0-9]{1,8}/i;
  const PROD_HEADER_RE =
    /D[ae][ilf1][a-z]{1,8}\s*[/|]\s*H[ae][nr]d[aeo]d(?:\s+Ov[ae]r)?|H[ae][nr]d[aeo]d\s+Ov[ae]r|\b\d+\s*(?:Orders?|Ord[aeo]rs?|Qrder)\b|\bOrders?\b|\bOr[gd]ers?\b/i;
  const PROD_STOP_RE = new RegExp(
    `${PROD_TITLE_RE.source}|D[ae][ilf1][a-z]{1,8}\\s*[/|]\\s*H[ae][nr]d[aeo]d(?:\\s+Ov[ae]r)?|H[ae][nr]d[aeo]d\\s+Ov[ae]r|\\b\\d+\\s*(?:Orders?|Ord[aeo]rs?|Qrder)\\b|Keuangan|Ringkasan`,
    "i"
  );
  let hcSource = "";
  const hcHeading = text.match(FHC_HEADING_RE);
  if (hcHeading && hcHeading.index !== undefined) {
    const afterStart = text.slice(hcHeading.index + hcHeading[0].length);
    const firstNewline = afterStart.indexOf("\n");
    const firstLine = firstNewline === -1 ? afterStart : afterStart.slice(0, firstNewline);
    const stopMatch = afterStart.match(PROD_STOP_RE);
    const hasImmediateStop =
      stopMatch &&
      stopMatch.index !== undefined &&
      afterStart.slice(0, stopMatch.index).trim().length < 8;
    const isSideBySide =
      PROD_TITLE_RE.test(firstLine) ||
      !!hasImmediateStop;

    if (isSideBySide) {
      const lines = afterStart.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(0, 55);
      const leftLines: string[] = [];
      for (let li = 0; li < lines.length; li++) {
        const line = lines[li];
        const trimmed = line.trim();
        if (/^(?:Keuangan|Ringkasan|Backlog|To\s+Expedite)\b/i.test(trimmed)) break;
        // Jika PSM 3 menumpuk kartu kanan Fleet Productivity di baris terpisah di bawah Fleet Head Counts, hentikan
        if (
          li > 0 &&
          ((PROD_TITLE_RE.test(trimmed) && trimmed.search(PROD_TITLE_RE) < 6) ||
            /^(?:D[ae][ilf1][a-z]{1,8}\s*[/|]\s*H[ae][nr]d[aeo]d|H[ae][nr]d[aeo]d\s+Ov[ae]r|\d+\s*(?:Orders?|Ord[aeo]rs?)\b)/i.test(trimmed))
        ) {
          break;
        }
        let left = line;
        // Jika kolom Fleet Productivity punya header/baris kedua (Delivered/Handed Over, Orders), potong sebelum itu
        const prodCut = left.search(PROD_HEADER_RE);
        if (prodCut !== -1) left = left.slice(0, prodCut);
        // Jika header "Actual/Schedule" sejajar dengan baris "2WH/4WH/Lainnya/Others" milik Fleet Productivity di kanan, buang bagian kanan
        if (/Act[a-z]{1,4}\s*\/?\s*Sc[a-z]{2,8}/i.test(left)) {
          const rightTableCut = left.search(/[ \t]+(?:(?:2|Z)[809BNM]?[ \t]*W?[ \t]*H|(?:4|A)[ \t]*W?[ \t]*H|W[ \t]*H|Lainnya|Others)\b/i);
          if (rightTableCut !== -1) left = left.slice(0, rightTableCut);
        }
        // Jika di baris yang sama ada label 2WH/4WH/Lainnya/Others milik Fleet Productivity setelah rasio Head Counts, potong sebelum label kanan itu
        const labelAfterRatio = left.match(
          /^([\s\S]*?(?:\d{1,3}|-)\s*\/\s*(?:\d{1,3}|-)[\s\S]*?)[ \t]+(?=(?:(?:2|Z)[809BNM]?[ \t]*W?[ \t]*H|(?:4|A)[ \t]*W?[ \t]*H|W[ \t]*H|Lainnya|Others)\b)/i
        );
        if (labelAfterRatio) left = labelAfterRatio[1];
        // Jika di baris yang sama ada 2WH/4WH/Lainnya/Others milik Fleet Productivity setelah kolom Head Counts, potong di kemunculan ke-2
        const secondRowLabel = left.match(
          /^([\s\S]*?\b(?:(?:2|Z)[809BNM]?[ \t]*W?[ \t]*H|(?:4|A)[ \t]*W?[ \t]*H|W[ \t]*H|Lainnya|Others)\b[\s\S]*?)[ \t]+(?=(?:(?:2|Z)[809BNM]?[ \t]*W?[ \t]*H|(?:4|A)[ \t]*W?[ \t]*H|W[ \t]*H|Lainnya|Others)\b)/i
        );
        if (secondRowLabel) left = secondRowLabel[1];
        leftLines.push(left);
      }
      hcSource = leftLines.join("\n");
    } else {
      hcSource = stopMatch && stopMatch.index !== undefined
        ? afterStart.slice(0, Math.min(stopMatch.index, 1800))
        : afterStart.slice(0, 1800);
    }
  } else {
    // Fallback jika header "Fleet Head Counts" terpotong OCR, tapi label "Actual/Schedule" atau Dedicated+KurirPlus terbaca (bukan Fleet Productivity!)
    const actualMatch =
      text.match(/Act[a-z]{1,4}\s*\/?\s*Sc[a-z]{2,8}/i) ??
      (!/\b(?:F[il1][aeo]{1,3}[rt]\s+P[a-z0-9]{0,3}[o0]du|D[ae][ilf][a-z]{2,7}\s*\/\s*Hand|\b\d*\s*Orders?\b)/i.test(text)
        ? text.match(/Dedicated[\s\S]{0,60}?K[au]r[a-z]{0,4}\s+P[a-z]{1,4}\b/i)
        : null);
    if (!actualMatch || actualMatch.index === undefined) return result;
    const rawStart = Math.max(0, actualMatch.index - 250);
    let prefix = text.slice(rawStart, actualMatch.index);
    // Jangan ikutkan teks tabel In Hub Status / Fleet Status di atas Fleet Head Counts
    const prevTableMatches = [...prefix.matchAll(/(?:In\s+Hub|Fleet\s+stat|Transported|Received|Assigning|Assigned|Delivering|Delivered|On[\s\-]*hold|\d+%\))/gi)];
    if (prevTableMatches.length > 0) {
      const last = prevTableMatches[prevTableMatches.length - 1];
      if (last.index !== undefined) {
        prefix = prefix.slice(last.index + last[0].length);
      }
    }
    const suffixRaw = text.slice(actualMatch.index, actualMatch.index + 700);
    const stopMatch = suffixRaw.match(PROD_STOP_RE);
    const suffix = stopMatch && stopMatch.index !== undefined
      ? suffixRaw.slice(0, stopMatch.index)
      : suffixRaw;
    hcSource = prefix + suffix;
  }

  const hcNorm = hcSource.replace(/[–—−]/g, "-");
  // Rasio kurir maksimal 3 digit (0-999) atau "-", bukan persentase ("15/50000%)") atau tanggal ("11/11/2026")
  const RATIO_RE = /(?<![\d.])((?:\d{1,3}|-))\s*\/\s*(?:\d{1,3}|-)(?![\d.%\/])/g;

  // Pola toleran OCR untuk Kurir Plus, Mitra ("Mitra"/"Mltra"/"Mira"/"Mita"/"Miva"/"Mia"), dan Actual
  const KP_PAT = "K[auo][rt][a-z0-9]{0,5}\\s+P[a-z0-9]{1,5}";
  const MITRA_PAT = "(?:M[il1]?[tvr]{1,2}a|Mia|M[aei1]ra|Miss)";
  const ACT_PAT = "A[ce]?t[a-z0-9]{1,6}";

  // Ekstrak angka total header Dedicated / Kurir Plus / Mitra (angka besar di bawah label masing-masing)
  let dedicatedTotal: number | null = null;
  let kurirPlusTotal: number | null = null;
  let mitraTotal: number | null = null;
  const attOrPctLine =
    "(?:(?:Att|At[aeio]|Ada|An|Ate|Ame|Lte|Adm|Emo|Empo)[a-z]{2,12}|(?:Rate|Sate|Nate|fate)\\b|(?:1[06eO][0O]|\\d{2,3})(?:[.,]\\d{1,2})?\\s*%|\\b100[.,]?0[8%])";
  const hdrLineMatch =
    hcNorm.match(/De[a-z]{3,8}\b(?![^\n]*Actual)[^\n]*\n\s*(\d{1,3}(?:[ \t]+\d{1,3}){0,2})(?!\s*\/)\b/i) ??
    hcNorm.match(
      new RegExp(`(?:^|\\n)[ \\t]*(\\d{1,3}[ \\t]+\\d{1,3}(?:[ \\t]+\\d{1,3})?)[ \\t]*(?=\\r?\\n[ \\t]*[^\\n]*${attOrPctLine})`, "i")
    );
  if (hdrLineMatch) {
    const hdrNums = hdrLineMatch[1].trim().split(/\s+/).map((x) => parseInt(x, 10));
    if (hdrNums[0] != null && !isNaN(hdrNums[0])) dedicatedTotal = hdrNums[0];
    if (hdrNums[1] != null && !isNaN(hdrNums[1])) kurirPlusTotal = hdrNums[1];
    if (hdrNums[2] != null && !isNaN(hdrNums[2])) mitraTotal = hdrNums[2];
  }
  if (kurirPlusTotal === null) {
    const kpHdr = hcNorm.match(new RegExp(`${KP_PAT}\\b(?![^\\n]*Actual)[^\\n]*\\n\\s*(\\d{1,3})(?!\\s*\\/)\\b`, "i"));
    if (kpHdr) kurirPlusTotal = parseInt(kpHdr[1], 10);
  }
  if (mitraTotal === null) {
    const mHdr = hcNorm.match(new RegExp(`(?:M[il1]?[tvr]{1,2}a|Mia|M[aei1]ra|W[il]s)\\b(?![^\\n]*Actual)[^\\n]*\\n\\s*(\\d{1,3})(?!\\s*\\/)\\b`, "i"));
    if (mHdr) mitraTotal = parseInt(mHdr[1], 10);
  }
  // Jika baris label Dedicated / Kurir Plus / Mitra sejajar dan sebagian angka header di baris bawahnya rusak (mis. `1"  1"  6`), ekstrak per posisi kolom
  if (dedicatedTotal === null || kurirPlusTotal === null || mitraTotal === null) {
    const hdrLabelRe = new RegExp(
      `De[a-z]{3,8}\\b[^\\n]*${KP_PAT}[^\\n]*(?:M[il1]?[tvr]{1,2}a|Mia|M[aei1]ra|W[il]s)\\b(?![^\\n]*Actual)[^\\n]*\\r?\\n([^\\r\\n]+)`,
      "i"
    );
    const multiHdr = hcNorm.match(hdrLabelRe);
    if (multiHdr) {
      const hdrCells = multiHdr[1].trim().split(/\s{2,}/).filter(Boolean);
      if (hdrCells.length >= 3) {
        const numOrNull = (s: string) => (/^\d{1,3}$/.test(s.trim()) ? parseInt(s.trim(), 10) : null);
        if (dedicatedTotal === null) dedicatedTotal = numOrNull(hdrCells[0]);
        if (kurirPlusTotal === null) kurirPlusTotal = numOrNull(hdrCells[1]);
        if (mitraTotal === null) mitraTotal = numOrNull(hdrCells[2]);
      }
    }
  }

  // Parse satu sel rasio: dukung "X/Y", "-/-", dan kasus OCR kehilangan "/" (mis. "1818" -> 18, "22" -> 2, "272" -> 2)
  const parseHeadCountCell = (cell: string, colMaxHint?: number | null): number | null => {
    const ratioMatch = cell.match(/(?<![\d.])((?:\d{1,3}|-))\s*\/\s*(?:\d{1,3}|-)(?![\d.%\/])/);
    if (ratioMatch) return ratioNum(ratioMatch[1]);
    const token =
      cell.trim().match(/^(\d{1,6})$/)?.[1] ??
      cell.trim().match(/^(\d{1,3})["'!\/|Il\]]+$/)?.[1];
    if (!token) return null;
    if (token.length >= 4 && token.length % 2 === 0) {
      const half = token.length / 2;
      const left = parseInt(token.slice(0, half), 10);
      const right = parseInt(token.slice(half), 10);
      if (left === right || (left <= right && right <= 250 && parseInt(token, 10) > 250)) {
        return left;
      }
    }
    if (token.length === 3 && token[0] === token[2] && parseInt(token, 10) > (colMaxHint ?? 99)) {
      return parseInt(token[0], 10);
    }
    if (
      token.length === 2 &&
      token[0] === token[1] &&
      (colMaxHint == null || parseInt(token, 10) > colMaxHint)
    ) {
      return parseInt(token[0], 10);
    }
    const n = parseInt(token, 10);
    return n <= (colMaxHint ?? 200) ? n : null;
  };

  // Normalisasi angka "1" yang terbaca I/l/| di sekitar "/" pada sel rasio Head Counts (mis. "1/I", "I/1", "1|1", "1/l")
  const normalizeRatioTokens = (s: string): string =>
    s
      .replace(/(^|\s)([Il|!])\s*[\/|]\s*([Il|!])(?=\s|$)/g, "$11/1")
      .replace(/(^|\s)([Il|!])\s*\/\s*(\d{1,3})\b/g, "$11/$3")
      .replace(/\b(\d{1,3})\s*\/\s*([Il|!i'"\]])(?=\s|$)/g, "$1/1")
      .replace(/\b(\d{1,3})\s*\|\s*(\d{1,3})\b/g, "$1/$2")
      .replace(/(\d)\s*\/\s*(\d)/g, "$1/$2");

  const parseCols = (segment: string, colHints?: (number | null)[]): (number | null)[] => {
    const normSeg = normalizeRatioTokens(segment).replace(/^[\s|[\]().,:;]+/, "");
    // Ambil baris pertama yang berisi angka baris ini agar tidak menggabungkan angka lintas baris (mis. PSM 11 sparse)
    const firstLine = normSeg.split(/\n+/).map((l) => l.trim()).find(Boolean) ?? "";
    const clean = firstLine.replace(/\s+/g, " ").trim();
    const ratios = [...clean.matchAll(RATIO_RE)];
    if (ratios.length >= 3) {
      return ratios.slice(0, 3).map((m) => ratioNum(m[1]));
    }
    // Pertahankan posisi kolom jika salah satu sel gagal OCR atau kehilangan "/" (dipisahkan >= 2 spasi)
    const cells = firstLine.split(/\s{2,}/).filter(Boolean);
    if (cells.length >= 3) {
      return cells.slice(0, 3).map((c, idx) => parseHeadCountCell(c, colHints?.[idx]));
    }
    const lineTokens = firstLine.split(/\s+/).filter(Boolean);
    if (lineTokens.length >= 3) {
      const parsedTokens = lineTokens.slice(0, 3).map((c, idx) => parseHeadCountCell(c, colHints?.[idx]));
      if (parsedTokens.some((v) => v !== null)) return parsedTokens;
    }
    if (cells.length === 2) {
      const pair = cells.map((c, idx) => parseHeadCountCell(c, colHints?.[idx]));
      if (pair.every((v) => v !== null)) return pair;
    }
    if (ratios.length > 0) return ratios.map((m) => ratioNum(m[1]));
    if (cells.length === 1) {
      const val = parseHeadCountCell(cells[0], colHints?.[0]);
      return val !== null ? [val] : [];
    }
    return [];
  };

  // 1. Cari baris "2WH" dan "4WH" (pakai [ \t]* agar tidak menyambung huruf lintas baris seperti "Soma\nWH")
  const ROW4_PAT = "(?:(?:^|[^A-Za-z])(?:4|A)(?:[A-Z]?[ \\t]*W[ \\t]*H|[nr][ \\t]*H)|(?:^|[^0-9A-Za-z])[aA][ \\t]*H(?=[ \\t\\r\\n\\d/|]|$))";
  const m2whRaw = hcNorm.match(
    new RegExp(
      `(?:(?:2|Z)(?:[ \\t]*W[ \\t]*H|[809BNM][ \\t]*H)|(?:^|[^4Aa0-9A-Za-z])W[ \\t]*H(?=[ \\t\\r\\n\\d/|]|$))([\\s\\S]{0,600}?)(?:${ROW4_PAT}|Lainnya|Others|Lawr[a-z]{1,4}|Dedicated\\s+${ACT_PAT}|${KP_PAT}\\s+${ACT_PAT}|${MITRA_PAT}\\s+${ACT_PAT}|$)`,
      "i"
    )
  );
  // Jangan ambil baris 2WH dari Fleet Productivity jika muncul setelah baris 4WH/Lainnya milik Fleet Head Counts
  const m2wh =
    m2whRaw &&
    !/(?:^|\n)[ \t]*(?:4[ \t]*W[ \t]*H|Lainnya|Others)\b/i.test(
      hcNorm.slice(0, m2whRaw.index ?? 0)
    )
      ? m2whRaw
      : null;
  if (m2wh) {
    const cols = parseCols(m2wh[1], [dedicatedTotal, kurirPlusTotal, mitraTotal]);
    if (cols[0] !== undefined && cols[0] !== null) result.dedicated_2wh  = cols[0];
    if (cols[1] !== undefined && cols[1] !== null) result.kurir_plus_2wh = cols[1];
    if (cols[2] !== undefined && cols[2] !== null) result.mitra_2wh      = cols[2];
  } else {
    // Fallback posisional ketat hanya pada baris tepat di bawah header tabel ("Vehicle Type / Actual/Schedule") bila label "2WH" salah baca (mis. "ww" / "TH")
    const afterColHdr = hcNorm.match(
      /(?:V[aeo][htl]?[il]?[o0]?[a-z]{0,4}\s+T[ya]p[ae]|Act[a-z]{1,4}\s*\/?\s*Sc[a-z]{2,8}|DOSCH\w*[ \t]+AC[a-z]+)[^\n]*\r?\n[ \t]*([^\r\n]+)/i
    );
    if (afterColHdr && !/(?:Lainnya|Others|Lar[a-z]{2,5}|Lawr[a-z]{1,4})/i.test(afterColHdr[1])) {
      const rawCells = afterColHdr[1].trim().split(/\s{2,}/).filter(Boolean);
      const stripped =
        rawCells.length >= 4
          ? rawCells.slice(1).join("  ")
          : afterColHdr[1].replace(/^[^\d\s/-]+(?:[ \t]+|$)/, "");
      if (/\d[ \t]*\/[ \t]*\d|\b\d{4}\b/.test(stripped)) {
        const cols = parseCols(stripped, [dedicatedTotal, kurirPlusTotal, mitraTotal]);
        if (cols[0] !== undefined && cols[0] !== null) result.dedicated_2wh  = cols[0];
        if (cols[1] !== undefined && cols[1] !== null) result.kurir_plus_2wh = cols[1];
        if (cols[2] !== undefined && cols[2] !== null) result.mitra_2wh      = cols[2];
      }
    }
  }

  let kurir_plus_4wh: number | null = null;
  let m4whRatioCount = 0;
  const m4wh = hcNorm.match(
    new RegExp(
      `${ROW4_PAT}([\\s\\S]{0,600}?)(?:Lainnya|Others|Lar[a-z]{2,5}|Lawr[a-z]{1,4}|Dedicated\\s+${ACT_PAT}|${KP_PAT}|${MITRA_PAT}|$)`,
      "i"
    )
  );
  if (m4wh) {
    const ded4Hint =
      dedicatedTotal !== null && result.dedicated_2wh !== null
        ? Math.max(0, dedicatedTotal - result.dedicated_2wh)
        : null;
    const kp4Hint =
      kurirPlusTotal !== null && result.kurir_plus_2wh !== null
        ? Math.max(0, kurirPlusTotal - result.kurir_plus_2wh)
        : null;
    const m4Hint =
      mitraTotal !== null && result.mitra_2wh !== null
        ? Math.max(0, mitraTotal - result.mitra_2wh)
        : null;
    const row4Clean = normalizeRatioTokens(
      m4wh[1].split(/\n+/).map((l) => l.trim()).find(Boolean) ?? ""
    );
    m4whRatioCount = [...row4Clean.matchAll(RATIO_RE)].length;
    const cols = parseCols(m4wh[1], [ded4Hint, kp4Hint, m4Hint]);
    // Bila kolom 1 ("1/1") terlewat saat OCR sehingga tersisa 2 rasio [0/0, 4/4] milik Kurir Plus & Mitra, jangan geser 0/0 menjadi Dedicated 4WH
    if (
      m4whRatioCount === 2 &&
      cols.length === 2 &&
      cols[0] === 0 &&
      ded4Hint !== null &&
      ded4Hint > 0 &&
      (m4Hint === null || cols[1] === m4Hint)
    ) {
      result.dedicated_4wh = ded4Hint;
      kurir_plus_4wh       = cols[0];
      result.mitra_4wh     = cols[1];
    } else {
      if (cols[0] !== undefined && cols[0] !== null) result.dedicated_4wh = cols[0];
      if (cols[1] !== undefined && cols[1] !== null) kurir_plus_4wh       = cols[1];
      if (cols[2] !== undefined && cols[2] !== null) result.mitra_4wh     = cols[2];
    }
  }

  // 2. Fallback layout vertikal per kolom (Dedicated -> Kurir Plus -> Mitra)
  const lastNonEmptyLine = (s: string) =>
    s.split(/\n/).map((l) => l.trim()).filter(Boolean).slice(-1)[0] ?? "";
  const ROW_LABEL_IN_BLOCK = /\bDedicated\b|\b(?:2|Z)?[ \t]*W[ \t]*H\b|\b(?:4|A)[ \t]*W[ \t]*H\b|Attendance/i;

  if (result.dedicated_2wh === null) {
    const dStop = `${ROW4_PAT}|Lainnya|${KP_PAT}|${MITRA_PAT}|To\\s+Handover|To\\s+Deliver|Fleet\\s+status|Selesai|Attendance|$`;
    const dMatch = hcNorm.match(
      new RegExp(
        `(?:^|\\n)[^\\n]{0,20}(?![^\\n]*(?:Vehicle|${KP_PAT}|${MITRA_PAT}))De[a-z]{3,9}\\s+${ACT_PAT}[^\\n]*\\n([\\s\\S]{0,260}?)(?=${dStop})`,
        "i"
      )
    );
    if (dMatch && !/\bAttendance\b|\bKurir\b|\bMitra\b/i.test(dMatch[1])) {
      const ratios = [...dMatch[1].matchAll(RATIO_RE)];
      if (ratios[0]) {
        result.dedicated_2wh = ratioNum(ratios[0][1]);
      } else {
        const numLine = dMatch[1].split(/\n/).map((l) => l.trim()).find((l) => /\d/.test(l) && !/%/.test(l));
        if (numLine) {
          const val = parseHeadCountCell(numLine, dedicatedTotal);
          if (val !== null) result.dedicated_2wh = val;
        }
      }
    }
  }

  if (result.kurir_plus_2wh === null) {
    const kpStop = `(?:^|\\n)[ \\t]*${MITRA_PAT}\\b|${MITRA_PAT}\\s+${ACT_PAT}|To\\s+Deliver|Fleet\\s+status|Selesai|Attendance|$`;
    const kpMatch =
      hcNorm.match(
        new RegExp(
          `(?:^|\\n)[^\\n]{0,20}${KP_PAT}\\s+${ACT_PAT}[^\\n]*\\n([\\s\\S]{0,450}?)(?=${kpStop})`,
          "i"
        )
      ) ??
      hcNorm.match(
        new RegExp(
          `(?:^|\\n)[^\\n]{0,15}${KP_PAT}\\b(?![^\\n]*(?:Attendance|${MITRA_PAT}))([\\s\\S]{0,450}?)(?=${kpStop})`,
          "i"
        )
      );
    if (kpMatch && !ROW_LABEL_IN_BLOCK.test(kpMatch[1])) {
      const prevLine = lastNonEmptyLine(hcNorm.slice(0, kpMatch.index ?? 0));
      if (!new RegExp(`Dedicated\\s+${ACT_PAT}`, "i").test(prevLine)) {
        const ratios = [...kpMatch[1].matchAll(RATIO_RE)];
        if (ratios[0]) {
          const kpVal = ratioNum(ratios[0][1]);
          // Jangan terima "0" (sering bocor dari 4WH 0/0 saat sel 7/7 gagal OCR) bila total header Kurir Plus > 0
          if (kpVal !== null && !(kpVal === 0 && kurirPlusTotal !== null && kurirPlusTotal > 0)) {
            result.kurir_plus_2wh = kpVal;
          }
        }
      }
    }
  }
  if (result.mitra_2wh === null || result.mitra_4wh === null) {
    const mMatch =
      hcNorm.match(
        new RegExp(
          `(?:^|\\n)[^\\n]{0,20}${MITRA_PAT}\\s+${ACT_PAT}[^\\n]*\\n([\\s\\S]{0,260}?)(?=To\\s+Deliver|Fleet\\s+status|Fleet\\s+Productivity|Selesai|$)`,
          "i"
        )
      ) ??
      hcNorm.match(
        new RegExp(
          `${KP_PAT}\\b[\\s\\S]{0,120}?${MITRA_PAT}(?=\\s+${ACT_PAT})\\b(?![^\\n]*\\n\\s*\\d+\\s*\\n[^\\n]*Attendance)([\\s\\S]{0,260})`,
          "i"
        )
      );
    const hasMultiRatioLine = mMatch
      ? mMatch[1].split(/\r?\n/).some((l) => [...l.matchAll(RATIO_RE)].length >= 2)
      : false;
    if (
      mMatch &&
      !hasMultiRatioLine &&
      !ROW_LABEL_IN_BLOCK.test(mMatch[1]) &&
      !new RegExp(`\\b${KP_PAT}\\b`, "i").test(mMatch[1])
    ) {
      const prevLine = lastNonEmptyLine(hcNorm.slice(0, mMatch.index ?? 0));
      if (!new RegExp(`(?:Dedicated|${KP_PAT})\\s+${ACT_PAT}`, "i").test(prevLine)) {
        const ratios = [...mMatch[1].matchAll(RATIO_RE)];
        if (result.mitra_2wh === null && ratios[0]) result.mitra_2wh = ratioNum(ratios[0][1]);
        if (result.mitra_4wh === null && ratios[1]) result.mitra_4wh = ratioNum(ratios[1][1]);
      }
    }
  }

  // Turunkan nilai sel 2WH/4WH yang hilang OCR dari angka total header (hanya bila total >= bagian, agar angka terpotong mis. "2" vs "13" tidak menghasilkan 0 palsu)
  const hasPositiveOthers = /\b(?:Lainnya|Others)[ \t]+(?:[1-9]\d*\s*\/\s*\d|[1-9]\d*\b)/i.test(hcNorm);
  if (result.dedicated_2wh === null && dedicatedTotal !== null && result.dedicated_4wh !== null && dedicatedTotal >= result.dedicated_4wh) {
    result.dedicated_2wh = dedicatedTotal - result.dedicated_4wh;
  } else if (
    (result.dedicated_4wh === null || (result.dedicated_4wh === 0 && m4whRatioCount < 3 && !hasPositiveOthers)) &&
    dedicatedTotal !== null &&
    result.dedicated_2wh !== null &&
    dedicatedTotal >= result.dedicated_2wh
  ) {
    result.dedicated_4wh = dedicatedTotal - result.dedicated_2wh;
  }
  if (result.mitra_2wh === null && mitraTotal !== null && result.mitra_4wh !== null && mitraTotal >= result.mitra_4wh) {
    result.mitra_2wh = mitraTotal - result.mitra_4wh;
  } else if (result.mitra_4wh === null && mitraTotal !== null && result.mitra_2wh !== null && mitraTotal >= result.mitra_2wh) {
    result.mitra_4wh = mitraTotal - result.mitra_2wh;
  }
  if (result.kurir_plus_2wh === null && kurirPlusTotal !== null) {
    result.kurir_plus_2wh =
      kurir_plus_4wh !== null && kurirPlusTotal >= kurir_plus_4wh
        ? kurirPlusTotal - kurir_plus_4wh
        : kurirPlusTotal;
  }

  // Koreksi angka digit kembar ("11" dari "1/1" tanpa "/") bila jumlah 2WH + 4WH melebihi total header
  const isRepeatedDigitOf = (val: number, expected: number): boolean => {
    const s = String(val);
    return (
      expected >= 0 &&
      expected <= 9 &&
      (s === `${expected}${expected}` || s === `${expected}${expected}${expected}`)
    );
  };
  if (
    dedicatedTotal !== null &&
    result.dedicated_2wh !== null &&
    result.dedicated_4wh !== null &&
    result.dedicated_2wh + result.dedicated_4wh > dedicatedTotal
  ) {
    const rem4 = dedicatedTotal - result.dedicated_2wh;
    const rem2 = dedicatedTotal - result.dedicated_4wh;
    if (rem4 >= 0 && isRepeatedDigitOf(result.dedicated_4wh, rem4)) {
      result.dedicated_4wh = rem4;
    } else if (rem2 >= 0 && isRepeatedDigitOf(result.dedicated_2wh, rem2)) {
      result.dedicated_2wh = rem2;
    }
  }
  if (
    mitraTotal !== null &&
    result.mitra_2wh !== null &&
    result.mitra_4wh !== null &&
    result.mitra_2wh + result.mitra_4wh > mitraTotal
  ) {
    const rem2 = mitraTotal - result.mitra_4wh;
    const rem4 = mitraTotal - result.mitra_2wh;
    if (rem2 >= 0 && isRepeatedDigitOf(result.mitra_2wh, rem2)) {
      result.mitra_2wh = rem2;
    } else if (rem4 >= 0 && isRepeatedDigitOf(result.mitra_4wh, rem4)) {
      result.mitra_4wh = rem4;
    }
  }

  // 3. Jika Fleet Head Counts bernilai "-/-" / belum ada kurir ("Attendance Rate -%" tanpa rasio aktif > 0):
  //    tulis 0 pada semua hasil Fleet Head Counts.
  //    Abaikan angka persen atau tanggal (mis. "15/50000%)" atau "11/11/2026") agar tidak membatalkan deteksi "-/-".
  const hasPositiveRatio = /\b(?:[1-9]\d*\s*\/\s*\d{1,3}|\d{1,3}\s*\/\s*[1-9]\d*)\b(?!\s*[%\/])/.test(hcNorm);
  const hasAnyRatioSlash = /\d[ \t]*\/[ \t]*\d/.test(hcNorm);
  const hasAnyPositiveTotal =
    (dedicatedTotal ?? 0) > 0 || (kurirPlusTotal ?? 0) > 0 || (mitraTotal ?? 0) > 0;
  const hasActiveAttendance = /\b(?:100|[1-9]\d)(?:[.,]\d)?\s*%|\b100[.,]?0[8%]/i.test(hcNorm);
  const hasDashRatio = /-\s*\/\s*-/.test(hcNorm);
  const hasDashAttendance =
    /(?:Attendance|A[a-z]{4,9}nce)\s+Ra[a-z]{1,3}\s*[-~]\s*%/i.test(hcNorm) &&
    !/Attendance\s+Rate\s*\d/i.test(hcNorm);
  const hasEmptyHeaderDash =
    (/Updated\s*:\s*-/i.test(hcNorm) || /(?:^|\n)\s*-\s*(?:\n|$)/.test(hcNorm)) &&
    !hasActiveAttendance;
  const hasEmptyFhcCards =
    !hasPositiveRatio &&
    !hasAnyRatioSlash &&
    !hasAnyPositiveTotal &&
    dedicatedTotal === null &&
    kurirPlusTotal === null &&
    mitraTotal === null &&
    !hasActiveAttendance &&
    /(?:Att|Adm|A[nt]t|Ate)[a-z]{3,10}/i.test(hcNorm);
  if (hasEmptyFhcCards) {
    result.dedicated_2wh  = 0;
    result.kurir_plus_2wh = 0;
    result.dedicated_4wh  = 0;
    result.mitra_2wh      = 0;
    result.mitra_4wh      = 0;
  } else if (
    !hasPositiveRatio &&
    !hasAnyPositiveTotal &&
    !hasActiveAttendance &&
    !/\bAttendance\s+Rate\s*\d/i.test(hcNorm) &&
    (hasDashRatio || hasDashAttendance || hasEmptyHeaderDash)
  ) {
    result.dedicated_2wh  ??= 0;
    result.kurir_plus_2wh ??= 0;
    result.dedicated_4wh  ??= 0;
    result.mitra_2wh      ??= 0;
    result.mitra_4wh      ??= 0;
  }

  return result;
}

/**
 * Backlog — angka di tengah donut chart + tabel ageing
 *
 * Catatan penting saat user melakukan Ctrl+A -> Ctrl+C di halaman web FMS:
 * - Grafik Donut (Backlog = 388) dirender menggunakan <canvas>, sehingga angka 388
 *   TIDAK ADA di dalam teks clipboard!
 * - Yang ada di teks clipboard adalah:
 *   1. Legend chart: ">3 Days", "3 Days", "1-2 Days"
 *   2. Tabel Aging di sebelahnya:
 *      Aging | To Buyer | To Seller | To Transfer
 *      >3 Hari   12         0           3
 *      3 Hari    24         0           1
 *      1-2 Hari  339        3           6
 *   Jumlah seluruh sel di tabel Aging (12+0+3 + 24+0+1 + 339+3+6 = 388) SAMA PERSIS
 *   dengan angka di tengah donut chart Backlog (388)!
 */
/** Bersihkan tanggal, baris "Updated:...", jam, persentase, dan label hari agar angka tengah donut terisolasi bersih. */
function cleanDonutNoiseText(raw: string): string {
  return raw
    .replace(/^[^\n]*\b(?:U[po][cd]at[a-z]{1,5}|Upt[a-z]{2,6}|[a-z]?date[a-z]{1,4})\b[^\n]*/gim, "")
    .replace(
      /\b\d{1,2}[ \t]+(?:Jan|Feb|Mar|Apr|May|Mei|Jun|Jul|Aug|Agu|Sep|Oct|Okt|N[o0][vwy]|M[o0]v|Dec|Des)[A-Za-z]*(?:[ \t]+\d{1,4}(?:[:.]\d{2})?)?/gi,
      ""
    )
    .replace(/\b20\d{2}[-/]\d{1,2}[-/]\d{1,2}\b/g, "")
    .replace(/\b\d{1,2}[:.]\d{2}(?:[:.]\d{2})?(?!\d)/g, "")
    .replace(/\b20\d{2}\b/g, "")
    .replace(/>?[ \t]*\d+[ \t]*[-–~]?[ \t]*\d*[ \t]*(?:hari|days?|fawn|crea|joma|han)/gi, "")
    .replace(/\b[A-Za-z]+\d+[A-Za-z]*\b/g, "")
    .replace(/\b\d+[A-Za-z]+\b/g, "")
    .replace(/\bLINER[ \t]+\d+\b/gi, "")
    .replace(/\b\d{1,3}[.,]\d{1,2}\b/g, "")
    .replace(/\d+(?:[,.]\d+)?[ \t]*%/g, "");
}

/** Tolak angka kecil (< 10, mis. "2" terpotong dari "20") yang mustahil menghasilkan persentase slice donut yang terlihat (mis. 85,0% / 850%). */
export function isValidDonutForPcts(n: number, rawSectionText: string): boolean {
  if (n >= 10) return true;
  const pcts = [...rawSectionText.matchAll(/\b(\d{1,3}(?:[.,]\d+)?)\s*%/g)]
    .map((m) => {
      const raw = Number(m[1].replace(",", "."));
      if (!Number.isFinite(raw)) return null;
      // Tesseract sering menghilangkan koma pada "85,0%" / "15,0%" sehingga terbaca "850%" / "150%"
      return raw > 100 && raw <= 999 && !/[.,]/.test(m[1]) ? raw / 10 : raw;
    })
    .filter((p): p is number => p !== null && p >= 2 && p <= 98);
  if (pcts.length === 0) return true;
  return pcts.some((p) => {
    const cnt = Math.round((p / 100) * n);
    return cnt > 0 && cnt < n && Math.abs((cnt / n) * 100 - p) <= 1.5;
  });
}

/** Ambil potongan teks bagian Backlog atau To Expedite saja agar validasi persentase tidak tercampur donut lain. */
export function extractDonutSectionForPcts(text: string, kind: "Backlog" | "To Expedite"): string {
  if (kind === "Backlog") {
    const m = text.match(/Backlog([\s\S]{0,1200}?)(?:(?:\b[1Il|][ \t]+)?(?:To\s+Expedite|Operation\s+Progress)|$)/i);
    return m ? m[1] : text;
  }
  const m = text.match(/To\s+Expedite([\s\S]{0,1200}?)(?:(?:\b[1Il|][ \t]+)?Operation\s+Progress|$)/i);
  return m ? m[1] : text;
}

function extractBacklog(text: string): {
  backlog_total: number | null;
} {
  // 1. Ekstrak dari tabel Aging (paling akurat 100% saat Ctrl+A / Ctrl+V)
  // Batasi pencarian di antara "Backlog" dan "To Expedite" / "Operation Progress"
  const backlogBlockMatch = text.match(
    /Backlog([\s\S]{0,2000}?)(?:(?:\b[1Il|][ \t]+)?(?:To\s+Expedite|Operation\s+Progress)|$)/i
  );
  if (!backlogBlockMatch) {
    // Gambar ini bukan kartu Backlog (mis. Fleet Head Counts) -> jangan fabrikasi angka
    return { backlog_total: null };
  }
  const blockText = backlogBlockMatch[1];

  let to_buyer = 0, to_seller = 0, to_transfer = 0;
  let foundAgingRows = 0;

  // Format 1: per baris mengandung ">3 Hari 12 0 3" / ">3 Days 18 0 0", "3 Hari 24 0 1", "1-2 Hari 339 3 6"
  // Format 2 (multi-baris saat copy tabel): label ">3 Hari" di satu baris, 3 angka di baris-baris berikutnya
  // Catatan: gunakan lookahead tanpa \b di depan ">" karena ">" bukan word character!
  const agingRowRegex = /(?:>\s*3|\b3|\b1\s*[-–~]\s*2)\s*(?:Hari|Days?)\b([\s\S]{0,120}?)(?=(?:>\s*3|\b3|\b1\s*[-–~]\s*2)\s*(?:Hari|Days?)\b|Aging|To\s+Buyer|To\s+Expedite|$)/gi;
  for (const m of blockText.matchAll(agingRowRegex)) {
    const rowContent = m[1];
    // Ambil maks 3 angka pertama setelah label "* Hari" / "* Days"
    const nums = allNumbers(rowContent);
    if (nums.length >= 3) {
      to_buyer    += nums[0];
      to_seller   += nums[1];
      to_transfer += nums[2];
      foundAgingRows++;
    } else if (nums.length >= 1) {
      to_buyer    += nums[0];
      to_seller   += nums[1] ?? 0;
      to_transfer += nums[2] ?? 0;
      foundAgingRows++;
    }
  }

  // 2. Ekstrak angka di tengah donut chart (jika ada di OCR gambar)
  // Pada OCR gambar, angka di tengah donut (misal 388) selalu berada di bagian kiri baris (sebelum spasi panjang ke tabel kanan)
  let donut_total: number | null = null;
  const rawDonutLines = blockText.split(/\r?\n/);
  // Lewati baris pertama hanya bila berupa sisa baris judul "Backlog" (bukan angka donut langsung)
  const donutLines = /^\s*\d[\d.,]*\s*$/.test(rawDonutLines[0] ?? "") ? rawDonutLines : rawDonutLines.slice(1);
  const leftPieces: string[] = [];
  for (const line of donutLines) {
    // Ambil hanya bagian kiri baris (sebelum 10+ spasi berturut-turut atau kata Aging/Hari/Days)
    const splitWide = line.split(/\s{8,}/)[0] || "";
    const cut = splitWide.search(/Aging|To\s+Buyer|To\s+Seller|To\s+Transfer|(?:>\s*3|\b3|\b1\s*[-–~]\s*2)\s*(?:Hari|Days?)/i);
    leftPieces.push(cut !== -1 ? splitWide.slice(0, cut) : splitWide);
  }
  const leftOnly = leftPieces.join("\n");
  if (leftOnly) {
    const clean = cleanDonutNoiseText(leftOnly);

    // Utamakan angka >= 10 yang berada di paling awal baris (kiri)
    const startOfLineMatches = [...clean.matchAll(/^\s*(\d{2,6}(?:[.,]\d{3})*)\b/gm)]
      .map((m) => parseNumber(m[1]))
      .filter((n): n is number => n !== null && n >= 10 && n <= 99999);

    if (startOfLineMatches.length > 0) {
      donut_total = startOfLineMatches[0];
    } else {
      const candidates = (clean.match(/\b(\d{1,6}(?:[.,]\d{3})*)\b/g) || [])
        .map((v) => parseNumber(v))
        .filter((n): n is number => n !== null && n >= 10 && n <= 99999);
      donut_total = candidates[0] ?? null;
    }
  }

  // Jika tabel Aging lengkap terbaca (3 baris: >3 Hari, 3 Hari, 1-2 Hari), jumlah ketiganya = 100% akurat
  if (foundAgingRows >= 3) {
    return {
      backlog_total: to_buyer + to_seller + to_transfer,
    };
  }

  // Jika hanya sebagian baris Aging terbaca (misal dari OCR buram), gunakan hanya jika >= 2 baris terbaca
  const sumPartial = foundAgingRows >= 2 ? to_buyer + to_seller + to_transfer : null;
  return {
    backlog_total: donut_total ?? sumPartial,
  };
}

/**
 * Expedite — angka di tengah donut chart "To Expedite"
 *
 * Catatan penting:
 * - Di halaman FMS, di sebelah kanan "To Expedite" ada box "Linehaul Trip" yang berisi
 *   jam (11:22, 12:02) dan angka Order (20, 1.648, 2.300).
 * - Saat Ctrl+A -> Ctrl+C: karena donut "To Expedite" (23) adalah <canvas>, angka 23
 *   tidak ikut ter-copy ke teks clipboard, sehingga jika tidak dibatasi sebelum "Linehaul Trip",
 *   parser akan salah mengambil angka "7" (dari Updated: 7 Nov) atau "20" (dari Linehaul Trip)!
 * - Saat OCR Screenshot: dalam satu baris horizontal, "To Expedite" di kiri dan "Linehaul Trip" di kanan.
 *   Oleh karena itu setiap baris harus dipotong sebelum kolom "Linehaul" atau Trip ID ("LT0...").
 */
function extractExpedite(text: string): {
  total_expedite: number | null;
} {
  let total_expedite: number | null = null;

  // Ambil blok mulai dari "To Expedite" sampai sebelum "Operation Progress" (abaikan awalan ikon "1 ")
  const expMatch = text.match(/To\s+Expedite([\s\S]{0,1200}?)(?:(?:\b[1Il|][ \t]+)?Operation\s+Progress|$)/i);
  if (expMatch) {
    let rawBlock = expMatch[1];

    // Jika teks berasal dari Ctrl+A / Ctrl+C, "Linehaul Trip" muncul sebagai blok berurutan setelah "Super Expedite".
    // Potong segala sesuatu mulai dari "Linehaul" atau tabel Backlog ("Aging", "To Buyer", dll.) yang kadang terbaca setelah kolom kiri!
    const linehaulIdx = rawBlock.search(/Linehaul/i);
    // Cek apakah ini multi-column OCR (di mana "To Expedite" dan "Linehaul Trip" berada di baris pertama yang sama)
    const firstNewline = rawBlock.indexOf("\n");
    const isSideBySideOcr = linehaulIdx !== -1 && (firstNewline === -1 || linehaulIdx < firstNewline);

    if (!isSideBySideOcr) {
      const stopNonSide = rawBlock.search(
        /Linehaul|Aging|To\s+Buyer|To\s+Seller|To\s+Transfer|Backlog|LM\s+Hub\s+Aging|(?:>\s*3|\b3|\b1\s*[-–~]\s*2)\s*(?:Hari|Days?)/i
      );
      if (stopNonSide !== -1) {
        rawBlock = rawBlock.slice(0, stopNonSide);
      }
    } else {
      // Pada OCR berdampingan:
      // 1. Baris pertama adalah sisa baris judul ("To Expedite ... | Total | Hub | Fleet | Linehaul Trip"), buang baris pertama
      const lines = rawBlock.split(/\r?\n/);
      rawBlock = lines
        .slice(1)
        .map((line) => {
          // 2. Ambil hanya kolom paling kiri (sebelum 8+ spasi berturut-turut yang memisahkan dengan Linehaul Trip di kanan)
          const leftCol = line.split(/\s{8,}/)[0] || "";
          const cut = leftCol.search(
            /Linehaul|Loading|Memuat|Transporting|Aging|To\s+Buyer|To\s+Seller|To\s+Transfer|LM\s+Hub\s+Aging|(?:>\s*3|\b3|\b1\s*[-–~]\s*2)\s*(?:Hari|Days?)|Trip\s*ID|\bLT[0O]Q|\b\d{1,2}:\d{2}\s+\d{1,2}:\d{2}/i
          );
          const trimmed = cut !== -1 ? leftCol.slice(0, cut) : leftCol;
          // Hapus angka Transporting Linehaul yang diawali "-" (mis. "- 1.941" atau "\ | - 10")
          return trimmed.replace(/(?:^|[ \t|\\])[-\u2013\u2014][ \t]+\d[\d.,]*\b/g, "");
        })
        .join("\n");
      // Pastikan bila kolom kanan Aging/Backlog muncul setelah kolom kiri, tetap terpotong bersih
      const trailingStop = rawBlock.search(
        /Aging|To\s+Buyer|To\s+Seller|To\s+Transfer|Backlog|LM\s+Hub\s+Aging|(?:>\s*3|\b3|\b1\s*[-–~]\s*2)\s*(?:Hari|Days?)/i
      );
      if (trailingStop !== -1) rawBlock = rawBlock.slice(0, trailingStop);
    }

    // Bersihkan semua noise: "Updated: 7 Nov 18:48", tanggal, jam, tahun, persentase, dan token alfanumerik
    const clean = cleanDonutNoiseText(rawBlock);

    // Utamakan angka >= 1 yang berdiri sendiri di sebuah baris (ciri khas angka tengah donut "23")
    const standaloneMatches = [...clean.matchAll(/^\s*(\d{1,5}(?:[.,]\d{3})*)\s*$/gm)]
      .map((m) => parseNumber(m[1]))
      .filter((n): n is number => n !== null && n >= 1 && n <= 9999 && isValidDonutForPcts(n, rawBlock));
    if (standaloneMatches.length > 0) {
      total_expedite = standaloneMatches[0];
    } else {
      const candidates = (clean.match(/\b(\d{1,5}(?:[.,]\d{3})*)\b/g) || [])
        .map((v) => parseNumber(v))
        .filter((n): n is number => n !== null && n >= 1 && n <= 9999 && isValidDonutForPcts(n, rawBlock));
      total_expedite = candidates[0] ?? null;
    }
  }

  return { total_expedite };
}

/**
 * Parcel Sweeper — ekstrak Total dan Persentase Expected Order Scanned (%)
 *
 * Struktur di halaman FMS (Parcel Sweeper Task):
 * - Header: "Parcel Sweeper Task ID: PS20261106856489"
 * - Panel kiri:
 *   - Lingkaran: "100%" / "Expected Order Scanned"
 *   - Tabel ringkas di bawah lingkaran:
 *     Total       260
 *     Unscanned   0
 *     Scanned     260
 * - Panel kanan: Tabel daftar resi (Nomor Resi SPXID..., Scanned Status, Count Type, dll)
 */
function extractParcelSweeper(text: string): {
  parcel_sweeper_total:       number | null;
  parcel_sweeper_scanned_pct: number | null;
} {
  // Pastikan teks memang mengandung halaman Parcel Sweeper
  if (!isParcelSweeperPage(text)) {
    return { parcel_sweeper_total: null, parcel_sweeper_scanned_pct: null };
  }

  const isCardCrop = /^__PS_CARD__\b/.test(text);
  const srcText = text.replace(/^__PS_CARD__[^\n]*\r?\n?/, "");

  let total: number | null = null;
  let scanned_pct: number | null = null;

  // 1a. Prioritaskan persentase eksplisit yang tertulis langsung di kartu/halaman
  // (misal "93.55% Expected Order Scanned" atau OCR "1 00%"), karena angka pada
  // gauge SPX bisa berbeda tipis dari perhitungan kasar (Scanned / Total) * 100.
  const anchoredPct = srcText.match(
    /(\d+(?:[ \t]+\d+)*(?:[.,]\d+)?)[ \t]*%[\s\r\n]*Expected\s+Orders?\s+Scanned/i
  );
  const explicitPct =
    anchoredPct ?? srcText.match(/(\d+(?:[ \t]+\d+)*(?:[.,]\d+)?)[ \t]*%/i);
  if (explicitPct) {
    const p = parseNumber(explicitPct[1].replace(/[ \t]+/g, ""));
    if (p !== null && p >= 0 && p <= 100) scanned_pct = p;
  }

  // 1b. Cara Ctrl+A / Ctrl+C (Teks DOM bersih) atau OCR panel kiri yang terbaca utuh:
  // Cari pola eksplisit "Total <angka> Unscanned <angka> Scanned <angka>"
  const explicitTriple = srcText.match(
    /\bTotal\s+(\d[\d.,]*)\s+Unscanned\s+(\d[\d.,]*)\s+Scanned\s+(\d[\d.,]*)/i
  );
  if (explicitTriple) {
    total = parseNumber(explicitTriple[1]);
    const unscanned = parseNumber(explicitTriple[2]);
    const scanned   = parseNumber(explicitTriple[3]);
    if (scanned_pct === null) {
      if (total !== null && total > 0 && scanned !== null) {
        scanned_pct = Math.round((scanned / total) * 1000) / 10;
      } else if (total === 0) {
        scanned_pct = 100;
      } else if (unscanned === 0 && total !== null && total > 0) {
        scanned_pct = 100;
      }
    }
  }

  // Jika Total tertulis setelah kata "Total" sebelum "Unscanned" (toleran simbol ikon tooltip seperti "©", "®", "&", "(?)")
  if (total === null) {
    const totalBeforeUnscanned = srcText.match(
      /\bTotal\b[ \t:]*(\d[\d.,]*)(?:[^\d\n]{0,12})\s+(?:Unscanned|Unscammed)\b/i
    );
    if (totalBeforeUnscanned) {
      total = parseNumber(totalBeforeUnscanned[1]);
    }
  }

  // 2. Fallback untuk OCR Screenshot Parcel Sweeper:
  // Di OCR gambar berdampingan, panel kiri (lingkaran 100% + Total 260, Unscanned 0, Scanned 260)
  // berada di sebelah kiri tabel Nomor Resi (SPXID...).
  if (total === null || scanned_pct === null) {
    const lines = srcText.split(/\r?\n/);
    const leftColumnLines: string[] = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // Lewati baris header judul Task ID, filter pencarian, dan baris pagination ID/EN ("24 / Page", "< 1 2 3 4 5 >")
      if (
        /Parcel\s+Sweeper\s+Task\s+ID|Melompat|Halaman|Pergi\s+ke|\bGo\s+to\s+page\b|\d+\s*\/\s*Page\b|\bSearch\b.*\bReset\b|\bCount\s+Type\b.*\bExpected\b/i.test(
          trimmed
        ) ||
        /^[<\s]*1\s+2\s+3(?:\s+\d+)*[\s>]*$/.test(trimmed)
      ) {
        continue;
      }
      // Potong bagian kanan baris mulai dari kolom tabel resi (Nomor Resi, SPXID, LMHub, BackLog, Process for delivery, dll)
      const cut = line.search(
        /Nomor|Momot|SPX\s+Tracking|SPXID|SPX[I1l0O]|LM\s*Hub|LMI|LMALD|Back\s*Log|BakLog|BarkLon|Process|Count\s+Type|Count\s+Tepe|Next\s+Step|Scanned\s+Status|Expedite\s+Tag|Aging\s+Time|Final\s+Status|SOC_LH|Return\s+to\s+SOC|Rcturn_LMHub/i
      );
      let leftPart: string;
      if (cut !== -1) {
        leftPart = line.slice(0, cut);
      } else if (isCardCrop) {
        leftPart = line;
      } else {
        const kwIdx = line.search(/\b(?:Total|T[o0]ta[l1i]|Unscanned|Unscammed|Scanned|Expected)\b/i);
        leftPart = kwIdx !== -1 ? line.slice(kwIdx, kwIdx + 60) : line.slice(0, 42);
      }
      if (leftPart.trim()) leftColumnLines.push(leftPart);
    }

    const leftText = leftColumnLines.join("\n");

    // Cari persentase di kolom kiri (toleran spasi OCR seperti "1  00%" -> 100%, atau "98,5%")
    if (scanned_pct === null) {
      const pctMatch = leftText.match(/(\d+(?:[ \t]+\d+)*(?:[.,]\d+)?)[ \t]*%/);
      if (pctMatch) {
        const cleanedPct = pctMatch[1].replace(/[ \t]+/g, "");
        const p = parseNumber(cleanedPct);
        if (p !== null && p >= 0 && p <= 100) scanned_pct = p;
      }
    }

    // Cari urutan 3 angka vertikal di kolom kiri: [Total, Unscanned, Scanned]
    // Di mana Total == Unscanned + Scanned (misal [260, 0, 260])
    if (total === null) {
      // Hapus tanggal ("Date: 2026-11-11"), watermark, ikon "(?)" / "(2)" / "@", dan persentase
      const leftClean = leftText
        .replace(/\b(?:Tanggal|Tgl|[DO]ate)\b[^\n]*/gi, "")
        .replace(/\S*\/\d{4}-\d{2}-\d{2}(?:[ \t]+\d{2}:\d{2}:\d{2})?/gi, "")
        .replace(/\b20\d{2}[-/]\d{2}[-/]\d{2}(?:[ \t]+\d{2}:\d{2}:\d{2})?\b/g, "")
        .replace(/Expected\s+Orders?[\s\S]{0,20}?Scanned\s*(?:\([^)\n]*\))?/gi, "")
        .replace(/\(\s*[\d?@©®Q]+\s*\)/g, "")
        .replace(/(?<=\d)[ \t]+[?©®@Q](?=\s|$)/g, "")
        .replace(/\d+(?:[ \t]+\d+)*(?:[.,]\d+)?[ \t]*%/g, "");

      const labeledTotal = leftClean.match(/\b(?:Total|T[o0]ta[l1i])\b[ \t:]*(\d[\d.,]*)\b/i);
      const labeledUnscannedMatch = leftClean.match(
        /\b(?:Unscanned|Unscammed|Unscaned)\b[ \t:]*(\d[\d.,]*)\b/i
      );
      const labeledScannedMatch = leftClean.match(
        /(?<!Un)\b(?:Scanned|Scammed|Scaned)\b[ \t:]+(\d[\d.,]*)\b/i
      );
      const labeledUnscanned = labeledUnscannedMatch ? parseNumber(labeledUnscannedMatch[1]) : null;
      const labeledScanned = labeledScannedMatch ? parseNumber(labeledScannedMatch[1]) : null;

      if (labeledTotal) {
        total = parseNumber(labeledTotal[1]);
      } else if (labeledScanned !== null && labeledUnscanned !== null) {
        total = labeledScanned + labeledUnscanned;
      } else if (labeledScanned !== null && scanned_pct === 100) {
        total = labeledScanned;
      }

      if (total !== null && scanned_pct === null && labeledScanned !== null && total > 0) {
        scanned_pct = Math.round((labeledScanned / total) * 1000) / 10;
      }

      if (total === null) {
        const nums = (leftClean.match(/\b(\d{1,6}(?:[.,]\d{3})*)\b/g) || [])
          .map((v) => parseNumber(v))
          .filter((n): n is number => n !== null && n >= 0 && n <= 99999);

        // Cari pasangan (a, b, c) berurutan di mana a > 0 dan a === b + c (Total = Unscanned + Scanned)
        for (let i = 0; i + 2 < nums.length; i++) {
          const a = nums[i], b = nums[i + 1], c = nums[i + 2];
          if (a > 0 && a === b + c) {
            total = a;
            if (scanned_pct === null) {
              scanned_pct = Math.round((c / a) * 1000) / 10;
            }
            break;
          }
        }

        // Jika hanya 2 angka identik terbaca (Total=260 dan Scanned=260, sedangkan 0 terlewat)
        if (total === null) {
          for (let i = 0; i < nums.length; i++) {
            for (let j = i + 1; j < nums.length; j++) {
              if (nums[i] >= 5 && nums[i] === nums[j]) {
                total = nums[i];
                if (scanned_pct === null) scanned_pct = 100;
                break;
              }
            }
            if (total !== null) break;
          }
        }

        // Fallback terakhir: ambil angka pertama yang >= 5
        if (total === null) {
          const big = nums.filter((n) => n >= 5);
          if (big.length > 0) total = big[0];
        }
      }
    }
  }

  return {
    parcel_sweeper_total:       total,
    parcel_sweeper_scanned_pct: scanned_pct,
  };
}

/**
 * Helper bersama untuk ekstrak angka tengah donut dari teks OCR sparse (PSM 11).
 * Membersihkan tanggal, jam, persentase, dan label hari agar hanya angka donut
 * berdiri sendiri yang tersisa.
 */
function extractDonutSparseValue(
  text: string,
  headingRegex: RegExp,
  stopRegex: RegExp,
  maxVal: number,
  pickMode: "max" | "first" = "max"
): number | null {
  if (isParcelSweeperPage(text)) return null;
  const m = text.match(headingRegex);
  if (!m || m.index === undefined) return null;

  const afterHeading = text.slice(m.index + m[0].length, m.index + m[0].length + 1200);
  const stopIdx = afterHeading.search(stopRegex);
  const block = stopIdx !== -1 ? afterHeading.slice(0, stopIdx) : afterHeading;

  const clean = cleanDonutNoiseText(block);

  const standalone = [...clean.matchAll(/^\s*(\d{1,3}(?:[.,]\d{3})+|\d{1,5})\s*$/gm)]
    .map((mm) => parseNumber(mm[1]))
    .filter((n): n is number => n !== null && Number.isInteger(n) && n >= 1 && n <= maxVal && isValidDonutForPcts(n, block));
  if (standalone.length === 0) return null;
  return pickMode === "first" ? standalone[0] : Math.max(...standalone);
}

/**
 * Ekstrak angka Backlog dari teks OCR sparse (PSM 11).
 * Berguna saat PSM 3 melewatkan angka di dalam donut chart (mis. pada kartu Backlog).
 */
export function extractBacklogSparse(text: string): number | null {
  return extractDonutSparseValue(
    text,
    /Backlog/i,
    /(?:[1Il|]\s+)?To\s+Expedite|Operation\s+Progress|Linehaul\s+Trip|Fleet\s+Head|In\s+Hub\s+Status/i,
    99999,
    "max"
  );
}

/**
 * Ekstrak angka To Expedite dari teks OCR sparse (PSM 11).
 * Angka di tengah donut (mis. "11", "63") muncul sebagai baris tersendiri tepat di bawah judul.
 * Gunakan "first" dan hentikan sebelum Aging/Backlog/Linehaul agar angka tabel lain (mis. 18) tidak ikut terbaca.
 */
export function extractExpediteSparse(text: string): number | null {
  return extractDonutSparseValue(
    text,
    /To\s+Expedite/i,
    /Linehaul\s+Trip|Loading|Memuat|Transporting|Aging|To\s+Buyer|To\s+Seller|To\s+Transfer|Backlog|LM\s+Hub\s+Aging|(?:>\s*3|\b3|\b1\s*[-–~]\s*2)\s*(?:Hari|Days?)|Operation\s+Progress|Fleet\s+Head|In\s+Hub\s+Status/i,
    999,
    "first"
  );
}
