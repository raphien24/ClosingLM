"use client";

import { useState, useEffect, useCallback, useRef, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { ScreenshotZone, compressImageFile } from "@/components/input/ScreenshotZone";
import { OcrExampleGuide } from "@/components/input/OcrExampleGuide";
import { OcrPreviewTable } from "@/components/input/OcrPreviewTable";
import { ProductivityInputSection } from "@/components/productivity/ProductivityInputSection";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { useUserProfileDisplay } from "@/hooks/useAuth";
import { formatDate, detectAnomalies } from "@/lib/utils";
import { todayWIB } from "@/lib/dateUtils";
import {
  CUTOFF_10_KEYS,
  CUTOFF_CONFIG,
  CUTOFF_SLOTS,
  formatDurationHms,
  getCutoffWindowStatus,
  getDefaultInputCutoff,
  parseCutoffSlot,
} from "@/lib/cutoffUtils";
import { parseOcrText, detectParcelSweeperDates, extractBacklogSparse, extractExpediteSparse, isParcelSweeperPage, extractDonutSectionForPcts, isValidDonutForPcts } from "@/lib/ocrParser";
import { mergeOcrBatches } from "@/lib/ocrMerger";
import { runOcrLocally, OcrCancelledError } from "@/lib/ocrClient";
import { ClosingData, AnomalyField, CutoffSlot } from "@/types/closing";
import {
  ScanText,
  Upload,
  CheckCircle2,
  Plus,
  Calendar,
  History,
  FileSpreadsheet,
  ArrowRight,
  Loader2,
  Clock,
  Lock,
  XCircle,
  ShieldAlert,
} from "lucide-react";
import toast from "react-hot-toast";
import Link from "next/link";
import {
  NauticalChartBackdrop,
  CargoLogbookIcon,
} from "@/components/productivity/MaritimeAnimations";

interface OcrRow extends Partial<ClosingData> {
  anomalies: AnomalyField[];
}

type PageState = "idle" | "processing" | "preview" | "saving" | "done";
type ActiveTab = "closing" | "productivity";

const NUM_FIELDS: (keyof ClosingData)[] = [
  "in_hub_transported",
  "in_hub_received",
  "in_hub_assigning",
  "in_hub_assigned",
  "fleet_delivering",
  "fleet_delivered",
  "fleet_oh_volume",
  "fleet_oh_total",
  "dedicated_actual_2wh",
  "kurir_plus_actual_2wh",
  "dedicated_actual_4wh",
  "mitra_actual_2wh",
  "mitra_actual_4wh",
  "backlog_total",
  "total_expedite",
  "parcel_sweeper_total",
  "parcel_sweeper_scanned_pct",
];

const DRAFT_STORAGE_KEY_PREFIX = "closing_spx_draft_v2_";
const getDraftStorageKey = (slot: CutoffSlot) => `${DRAFT_STORAGE_KEY_PREFIX}${slot}`;

/** Validasi tanggal Parcel Sweeper terhadap tanggal closing yang dipilih user. */
function getParcelSweeperDateError(
  psDates: string[],
  targetDate: string,
  sourceLabel: string
): string | null {
  const mismatchedDate = psDates.find((d) => d !== targetDate);
  if (!mismatchedDate) return null;
  return `${sourceLabel} (${formatDate(mismatchedDate)}) tidak sesuai dengan tanggal closing yang dipilih (${formatDate(targetDate)}). Ubah tanggal closing di date picker jika ingin menginput tanggal lain.`;
}

/**
 * Hitung skor keyakinan per field (0–100) dari konsensus seluruh bacaan (Pass 1, Pass 2, Sparse, dan Crop zoom)
 * serta word-level confidence token angka dari Tesseract agar representatif terhadap akurasi teks metrik.
 */
function computeFieldConfidenceScore(
  finalVal: unknown,
  readings: unknown[],
  baseConf: number,
  options?: {
    tokenConf?: number;
    isCropTouch?: boolean;
    isPass2Only?: boolean;
    isPass1Only?: boolean;
  }
): number {
  const valid = readings.filter((v) => v != null);
  const target = String(finalVal);
  const agreeCount = valid.filter((v) => String(v) === target).length;
  const conflictCount = valid.filter((v) => String(v) !== target).length;
  const effectiveBase = Math.min(99, Math.max(baseConf || 0, options?.tokenConf ?? 0));

  if (agreeCount >= 3 && conflictCount === 0) return Math.min(99, Math.max(effectiveBase, 96));
  if (agreeCount >= 2 && conflictCount === 0) return Math.min(99, Math.max(effectiveBase, 94));
  if (agreeCount >= 2 && conflictCount > 0) return Math.min(98, Math.max(effectiveBase, 91));

  if (conflictCount > 0) {
    // Jika nilai diubah sengaja oleh crop zoom (mis. On-hold/Linehaul/2WH) tetap aman, kecuali konflik murni Pass 1 vs Pass 2
    return options?.isCropTouch
      ? Math.max(Math.min(effectiveBase || 88, 92), 86)
      : Math.min(Math.max(baseConf, 55), 68);
  }
  if (options?.isCropTouch) {
    return Math.max(Math.min(effectiveBase || 91, 95), 90);
  }
  if (options?.isPass2Only) {
    return Math.max(Math.min(effectiveBase || 89, 93), 86);
  }
  if (options?.isPass1Only) {
    return Math.max(Math.min(effectiveBase || 91, 95), 90);
  }
  return Math.max(Math.min(effectiveBase || 91, 95), 90);
}

function UnifiedInputContent() {
  const { hubName, isReadOnlyAdmin, isLoading: authLoading } = useUserProfileDisplay();
  const searchParams = useSearchParams();
  const router = useRouter();

  const initialTab: ActiveTab =
    searchParams.get("tab") === "productivity" ? "productivity" : "closing";
  const [activeTab, setActiveTab] = useState<ActiveTab>(initialTab);

  // Sync jika URL parameter tab berubah dari klik Navbar
  useEffect(() => {
    const t = searchParams.get("tab");
    if (t === "productivity") setActiveTab("productivity");
    else if (t === "closing") setActiveTab("closing");
  }, [searchParams]);

  const switchTab = (tab: ActiveTab) => {
    setActiveTab(tab);
    const url = tab === "productivity" ? "/input?tab=productivity" : "/input";
    router.replace(url, { scroll: false });
  };

  // Status dari komponen ProductivityInputSection untuk ditampilkan di badge Tab 2
  const [prodStatus, setProdStatus] = useState<{
    isDone: boolean;
    rowCount: number;
  }>({ isDone: false, rowCount: 0 });

  // ── State Input Closing / Cutoff ──────────────────────────
  const [selectedCutoff, setSelectedCutoff] = useState<CutoffSlot>(() => {
    const param = searchParams.get("cutoff");
    return param ? parseCutoffSlot(param) : getDefaultInputCutoff(todayWIB());
  });
  const [nowTick, setNowTick] = useState<Date>(() => new Date());
  const [todayCutoffStatus, setTodayCutoffStatus] = useState<Record<CutoffSlot, boolean>>({
    C1: false,
    C2: false,
    C3: false,
  });
  const [screenshots, setScreenshots] = useState<string[]>([]);
  const [ocrRow, setOcrRow] = useState<OcrRow | null>(null);
  const [detectedDate, setDetectedDate] = useState<string>(() => todayWIB());
  const [pageState, setPageState] = useState<PageState>("idle");
  const [overwriteModal, setOverwriteModal] = useState(false);
  const [pendingData, setPendingData] = useState<ClosingData | null>(null);
  const [previousData, setPreviousData] = useState<ClosingData | null>(null);
  const [recentHistory, setRecentHistory] = useState<ClosingData[]>([]);
  const [ocrConfidence, setOcrConfidence] = useState<number | null>(null);
  const [fieldConfidence, setFieldConfidence] = useState<Record<string, number>>({});
  const [ocrEngine, setOcrEngine] = useState<"paddle" | "tesseract" | null>(null);
  const [manualFields, setManualFields] = useState<string[]>([]);
  const [ocrStep, setOcrStep] = useState<string>("Mengoptimalkan gambar...");
  const [ocrElapsed, setOcrElapsed] = useState<number>(0);
  const [processingCount, setProcessingCount] = useState<number>(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const cancelledRef = useRef(false);
  const ocrBusyRef = useRef(false);
  const runOcrRef = useRef<((targetImages: string[]) => Promise<void>) | null>(null);

  useEffect(() => {
    const id = window.setInterval(() => setNowTick(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const windowStatus = getCutoffWindowStatus(selectedCutoff, detectedDate, nowTick);
  const isCutoffLocked = !windowStatus.isOpen;
  const activeCutoffCfg = CUTOFF_CONFIG[selectedCutoff];
  const isProcessing = pageState === "processing";
  const isSaving = pageState === "saving";
  const activeAnomalies = ocrRow ? detectAnomalies(ocrRow, previousData, selectedCutoff) : [];
  const hasAnomalies = activeAnomalies.length > 0;

  const isTodayClosingSaved =
    pageState === "done" ||
    todayCutoffStatus[selectedCutoff] ||
    (selectedCutoff === "C3" &&
      recentHistory.some((item) => item.tanggal === todayWIB()));

  // Gabungkan hasil baru ke ocrRow yang sudah ada (angka baru selalu menimpa data lama untuk kolom yang sama)
  const mergeIntoOcrRow = useCallback(
    (incoming: Partial<ClosingData>, dateDetected?: string | null) => {
      const nextDate = dateDetected || detectedDate;
      if (dateDetected) setDetectedDate(dateDetected);

      const allowedKeys =
        selectedCutoff === "C3" ? null : new Set<string>(CUTOFF_10_KEYS as string[]);
      const autoEntries = Object.entries(incoming).filter(
        ([k, v]) =>
          v !== null &&
          v !== undefined &&
          v !== "" &&
          (!allowedKeys || allowedKeys.has(k))
      );
      const autoKeys = autoEntries.map(([k]) => k);

      setOcrRow((prev) => {
        const merged: Record<string, unknown> = { ...(prev || {}) };
        for (const [k, v] of autoEntries) {
          merged[k] = v;
        }
        merged.nama_hub = hubName || (merged.nama_hub as string) || "";
        merged.tanggal = nextDate;
        merged.cutoff_slot = selectedCutoff;
        merged.anomalies = [];
        return merged as unknown as OcrRow;
      });
      if (autoKeys.length > 0) {
        setManualFields((prev) => prev.filter((f) => !autoKeys.includes(f)));
      }
      setPendingData(null);
      setPageState("preview");
    },
    [detectedDate, hubName, selectedCutoff]
  );

  // Ambil riwayat closing hub & status 3 cutoff hari ini
  useEffect(() => {
    if (!hubName) return;
    fetch(
      `/api/closing?date=${encodeURIComponent(detectedDate)}&cutoff=${encodeURIComponent(selectedCutoff)}`
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((json) => {
        if (!json) return;
        setPreviousData(json.previous || null);
        setRecentHistory(json.recentHistory || []);
        if (json.todayStatus) {
          setTodayCutoffStatus({
            C1: Boolean(json.todayStatus.C1),
            C2: Boolean(json.todayStatus.C2),
            C3: Boolean(json.todayStatus.C3),
          });
        }
      })
      .catch(() => {});
  }, [hubName, detectedDate, selectedCutoff, pageState]);

  // Pulihkan draft per slot cutoff dari localStorage
  useEffect(() => {
    try {
      const raw = localStorage.getItem(getDraftStorageKey(selectedCutoff));
      if (!raw) return;
      const saved = JSON.parse(raw) as {
        row: OcrRow;
        date: string;
        manualFields?: string[];
        ts: number;
      };
      if (saved?.row && Date.now() - (saved.ts || 0) < 12 * 3600 * 1000) {
        setOcrRow(saved.row);
        if (selectedCutoff === "C3" && saved.date) {
          setDetectedDate(saved.date);
        } else if (selectedCutoff !== "C3") {
          setDetectedDate(todayWIB());
        }
        if (Array.isArray(saved.manualFields)) setManualFields(saved.manualFields);
        setPageState("preview");
      }
    } catch {
      // abaikan
    }
  }, [selectedCutoff]);

  // Simpan draft otomatis ke localStorage per cutoff
  useEffect(() => {
    try {
      if (ocrRow && pageState === "preview") {
        localStorage.setItem(
          getDraftStorageKey(selectedCutoff),
          JSON.stringify({
            row: ocrRow,
            date: detectedDate,
            manualFields,
            ts: Date.now(),
          })
        );
      }
    } catch {
      // abaikan
    }
  }, [ocrRow, detectedDate, manualFields, pageState, selectedCutoff]);

  const handleSelectCutoff = useCallback(
    (nextCutoff: CutoffSlot) => {
      if (nextCutoff === selectedCutoff) return;
      setSelectedCutoff(nextCutoff);
      if (nextCutoff !== "C3") {
        setDetectedDate(todayWIB());
      }
      setScreenshots([]);
      setOcrRow(null);
      setOcrConfidence(null);
      setFieldConfidence({});
      setOcrEngine(null);
      setManualFields([]);
      setPendingData(null);
      setPageState("idle");
    },
    [selectedCutoff]
  );

  // Sinkronkan nama_hub & tanggal di ocrRow
  useEffect(() => {
    setOcrRow((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        nama_hub: hubName || prev.nama_hub || "",
        tanggal: detectedDate,
      };
    });
  }, [hubName, detectedDate]);

  // Global paste listener HANYA aktif saat berada di Tab "closing"
  useEffect(() => {
    if (activeTab !== "closing") return;

    const handler = (e: ClipboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      const activeTag = activeEl?.tagName;
      const activeInputType =
        activeTag === "INPUT"
          ? ((activeEl as HTMLInputElement).type || "text").toLowerCase()
          : "";
      const isTextEditorFocused =
        activeTag === "TEXTAREA" ||
        (activeTag === "INPUT" &&
          ["text", "search", "url", "email", "password"].includes(activeInputType));

      const items = Array.from(e.clipboardData?.items || []).filter((i) =>
        i.type.startsWith("image/")
      );
      if (items.length > 0) {
        if (isCutoffLocked) {
          e.preventDefault();
          toast.error(windowStatus.reason || "Pengisian cutoff sedang terkunci.");
          return;
        }
        if (ocrBusyRef.current || pageState === "processing") {
          toast("Proses OCR masih berjalan, tunggu sebentar...");
          return;
        }
        e.preventDefault();
        const blobs = items
          .map((item) => item.getAsFile())
          .filter((f): f is File => f !== null);
        if (blobs.length === 0) return;

        ocrBusyRef.current = true;
        Promise.all(blobs.map(compressImageFile))
          .then((dataUrls) => {
            const batch = [...screenshots, ...dataUrls];
            if (batch.length === 0) {
              ocrBusyRef.current = false;
              return;
            }
            // Hapus gambar dari area upload lalu langsung jalankan OCR
            setScreenshots([]);
            return runOcrRef.current?.(batch);
          })
          .catch(() => {
            ocrBusyRef.current = false;
            toast.error("Gagal memproses gambar dari clipboard.");
          });
        return;
      }

      if (isTextEditorFocused) return;

      const plainText = e.clipboardData?.getData("text/plain") || "";
      const htmlText = e.clipboardData?.getData("text/html") || "";
      const strippedHtml = htmlText
        ? htmlText
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;/gi, " ")
            .replace(/&gt;/gi, ">")
            .replace(/&lt;/gi, "<")
        : "";
      const text = plainText + "\n" + strippedHtml;

      if (
        plainText.length > 20 &&
        (isParcelSweeperPage(text) ||
          /transported|received|delivering|delivered|backlog|expedite|2wh|4wh/i.test(text))
      ) {
        if (isCutoffLocked) {
          e.preventDefault();
          toast.error(windowStatus.reason || "Pengisian cutoff sedang terkunci.");
          return;
        }
        e.preventDefault();
        const psDates = detectParcelSweeperDates(text);
        const parsed = parseOcrText(text);

        if (selectedCutoff === "C3") {
          const psErr = getParcelSweeperDateError(
            psDates,
            detectedDate,
            "Ditolak: Tanggal pada halaman Parcel Sweeper"
          );
          if (psErr) {
            toast.error(psErr, { duration: 6000 });
            return;
          }
        }

        const allowedKeys =
          selectedCutoff === "C3" ? null : new Set<string>(CUTOFF_10_KEYS as string[]);
        const extractedEntries = Object.entries(parsed.row).filter(
          ([k, v]) => v !== null && v !== undefined && (!allowedKeys || allowedKeys.has(k))
        );
        const countFields = extractedEntries.length;
        if (countFields > 0) {
          setFieldConfidence((prev) => {
            const next = { ...prev };
            for (const [k] of extractedEntries) {
              next[k] = 100;
            }
            return next;
          });
          mergeIntoOcrRow(parsed.row);
          if (
            /To\s+Expedite/i.test(plainText) &&
            parsed.row.total_expedite == null
          ) {
            toast.success(
              `${countFields} angka diekstrak (Backlog=${
                parsed.row.backlog_total ?? "-"
              })! Catatan: Angka tengah grafik "To Expedite" berupa gambar kanvas, silakan ketik angkanya atau paste screenshot.`,
              { duration: 6000 }
            );
          } else {
            toast.success(
              `${countFields} angka berhasil diekstrak langsung dari teks FMS (Akurasi 100%)!`
            );
          }
        }
      }
    };
    window.addEventListener("paste", handler);
    return () => window.removeEventListener("paste", handler);
  }, [activeTab, detectedDate, mergeIntoOcrRow, screenshots, pageState, selectedCutoff, isCutoffLocked, windowStatus.reason]);

  const runOcrForImages = async (targetImages: string[]) => {
    if (!targetImages.length) {
      ocrBusyRef.current = false;
      toast.error("Belum ada screenshot.");
      return;
    }
    ocrBusyRef.current = true;
    setProcessingCount(targetImages.length);
    setPageState("processing");
    cancelledRef.current = false;
    setOcrStep("Membaca screenshot di perangkat...");
    setOcrElapsed(0);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    // Timer elapsed detik
    const timer = setInterval(() => {
      setOcrElapsed((prev) => prev + 1);
    }, 1000);

    // Langkah status berkala agar pengguna tahu proses sedang berjalan lancar
    const stepTimeout1 = setTimeout(() => {
      setOcrStep("Mengekstrak teks & angka metrik...");
    }, 1500);
    const stepTimeout2 = setTimeout(() => {
      setOcrStep("Mencocokkan data kolom FMS & Parcel Sweeper...");
    }, 4000);

    // Timeout maksimal 90 detik mencegah hanging tak berujung
    const timeoutId = setTimeout(() => {
      controller.abort();
    }, 90000);

    try {
      const { texts, sparseTexts, confidences, tokenConfidences, altTexts, extraTexts } =
        await runOcrLocally(
          targetImages,
          {
            onProgress: (step) => setOcrStep(step),
            isCancelled: () => cancelledRef.current,
          }
        );

      clearTimeout(timeoutId);
      clearInterval(timer);
      clearTimeout(stepTimeout1);
      clearTimeout(stepTimeout2);

      const batches = [];
      let totalConf = 0;
      const fieldConf: Record<string, number> = {};

      for (let idx = 0; idx < texts.length; idx++) {
        const rawText = texts[idx];
        const altRawText = altTexts[idx] || "";
        const isPs = isParcelSweeperPage(rawText) || isParcelSweeperPage(altRawText);
        const psDates = (() => {
          const d1 = detectParcelSweeperDates(rawText);
          if (d1.length > 0) return d1;
          const d2 = detectParcelSweeperDates(altRawText);
          if (d2.length > 0) return d2;
          return detectParcelSweeperDates(`${rawText}\n${altRawText}\n${sparseTexts[idx] || ""}`);
        })();
        const parsed = parseOcrText(rawText);
        // Keyakinan per field: konsensus lintas-pass (pass 1 grayscale, pass 2 biner 200, dan crop zoom).
        const altParsed = parseOcrText(altRawText);
        const baseConf = confidences[idx] ?? 0;
        const rowRec = parsed.row as Record<string, unknown>;
        const pass1Snapshot: Record<string, unknown> = { ...rowRec };
        const altRec = altParsed.row as Record<string, unknown>;
        const agreedMainKeys = new Set<string>();
        const pass1OnlyKeys = new Set<string>();
        const pass2OnlyKeys = new Set<string>();
        const cropTouchKeys = new Set<string>();
        const cropRecs: Record<string, unknown>[] = [];
        for (const k of Object.keys(rowRec)) {
          const v1 = rowRec[k];
          const v2 = altRec[k];
          if (v1 == null && v2 == null) continue;
          if (v1 == null && v2 != null) {
            rowRec[k] = v2;
            pass2OnlyKeys.add(k);
          } else if (v2 == null) {
            pass1OnlyKeys.add(k);
          } else if (String(v1) === String(v2)) {
            agreedMainKeys.add(k);
          }
        }
        if (!isPs) {
          const hasSideBySideLinehaul = /Linehaul|Transporting|Loading|Aging|To\s+Buyer|\bLT[0O]Q/i.test(`${rawText}\n${altRawText}`);
          const applyFallback = (fk: keyof ClosingData, val: number | null | undefined) => {
            if (val == null || parsed.row[fk] != null) return;
            (parsed.row as Record<string, unknown>)[fk] = val;
            cropTouchKeys.add(fk);
          };

          const extraKeys = [
            "in_hub_transported",
            "in_hub_received",
            "in_hub_assigning",
            "in_hub_assigned",
            "fleet_delivering",
            "fleet_delivered",
            "fleet_oh_volume",
            "fleet_oh_total",
            "dedicated_actual_2wh",
            "kurir_plus_actual_2wh",
            "dedicated_actual_4wh",
            "mitra_actual_2wh",
            "mitra_actual_4wh",
            "backlog_total",
            "total_expedite",
          ] as const;
          const hasMain2whRatios = /(?:2|Z)\s*W\s*H[^\n]*(?:\d+\s*\/\s*\d+[^\n]*){2,}/i.test(
            `${rawText}\n${altRawText}`
          );
          let hasFhcLeftCrop = false;
          for (const cropText of extraTexts[idx] || []) {
            if (!cropText) continue;
            const isFhcLeft = cropText.startsWith("__FHC_LEFT__\n");
            const isFleetStatusCrop = cropText.startsWith("__FLEET_STATUS__\n");
            const isFleetStatusCompact = cropText.startsWith("__FLEET_STATUS_COMPACT__\n");
            const cropParsed = parseOcrText(cropText);
            cropRecs.push(cropParsed.row as Record<string, unknown>);
            for (const ek of extraKeys) {
              applyFallback(ek, cropParsed.row[ek] as number | null | undefined);
            }
            if (isFleetStatusCrop || isFleetStatusCompact) {
              const cropVol = cropParsed.row.fleet_oh_volume;
              const cropTot = cropParsed.row.fleet_oh_total;
              if (
                cropVol != null &&
                Number.isInteger(cropVol) &&
                !agreedMainKeys.has("fleet_oh_volume") &&
                ((cropVol > 0 && parsed.row.fleet_oh_volume === 0) ||
                  (parsed.row.fleet_oh_volume != null &&
                    !Number.isInteger(parsed.row.fleet_oh_volume)) ||
                  (parsed.row.fleet_oh_volume != null &&
                    cropTot != null &&
                    cropTot >= cropVol &&
                    parsed.row.fleet_oh_volume > (parsed.row.fleet_oh_total ?? cropTot)))
              ) {
                parsed.row.fleet_oh_volume = cropVol;
                cropTouchKeys.add("fleet_oh_volume");
              }
              if (
                cropTot != null &&
                cropTot > 0 &&
                parsed.row.fleet_oh_total === 0 &&
                !agreedMainKeys.has("fleet_oh_total")
              ) {
                parsed.row.fleet_oh_total = cropTot;
                cropTouchKeys.add("fleet_oh_total");
              }
              // Crop row-compacted otoritatif untuk On-hold jika Pass 1 & Pass 2 utama tidak sepakat (mis. tercemar Delivering Total 3.955)
              if (
                isFleetStatusCompact &&
                cropVol != null &&
                cropTot != null &&
                cropTot >= cropVol &&
                !agreedMainKeys.has("fleet_oh_total") &&
                parsed.row.fleet_oh_total !== cropTot
              ) {
                parsed.row.fleet_oh_total = cropTot;
                cropTouchKeys.add("fleet_oh_total");
              }
            }
            // Crop terisolasi kartu kiri Fleet Head Counts bebas dari Fleet Productivity kanan -> otoritatif menimpa angka order kanan (mis. 308/216/39)
            if (isFhcLeft && !/Delivered\s*\/\s*Handed|\b\d+\s*Orders?\b/i.test(cropText)) {
              const fhcKeysList = [
                "dedicated_actual_2wh",
                "kurir_plus_actual_2wh",
                "dedicated_actual_4wh",
                "mitra_actual_2wh",
                "mitra_actual_4wh",
              ] as const;
              // Deteksi bila pass penuh sebelumnya tercemar angka order dari kartu kanan Fleet Productivity (jauh lebih besar dari hasil crop kiri)
              const fullPagePolluted =
                !hasFhcLeftCrop &&
                fhcKeysList.some((fk) => {
                  const prevVal = parsed.row[fk];
                  const cropVal = cropParsed.row[fk];
                  return (
                    prevVal != null &&
                    cropVal != null &&
                    prevVal > Math.max(20, cropVal * 2)
                  );
                });
              if (fullPagePolluted) {
                for (const fk of fhcKeysList) {
                  if (cropParsed.row[fk] == null) {
                    parsed.row[fk] = undefined;
                  }
                }
              }
              let anyCropVal = false;
              for (const fhcKey of fhcKeysList) {
                const cVal = cropParsed.row[fhcKey];
                if (cVal == null) continue;
                anyCropVal = true;
                if (!hasFhcLeftCrop || (parsed.row[fhcKey] === 0 && cVal > 0)) {
                  parsed.row[fhcKey] = cVal;
                  cropTouchKeys.add(fhcKey);
                }
              }
              if (anyCropVal) hasFhcLeftCrop = true;
            }
            // Bila crop 3x membaca rasio 2WH eksplisit sementara full-page hanya menurunkan dari total header (atau terbaca 0), utamakan crop
            if (
              cropParsed.row.kurir_plus_actual_2wh != null &&
              (!hasMain2whRatios && /(?:2|Z)\s*W\s*H[^\n]*(?:\d+\s*\/\s*\d+[^\n]*){2,}/i.test(cropText) ||
                (parsed.row.kurir_plus_actual_2wh === 0 &&
                  cropParsed.row.kurir_plus_actual_2wh > 0 &&
                  !agreedMainKeys.has("kurir_plus_actual_2wh")))
            ) {
              parsed.row.kurir_plus_actual_2wh = cropParsed.row.kurir_plus_actual_2wh;
              cropTouchKeys.add("kurir_plus_actual_2wh");
            }
            // Bila Fleet Head Counts pada pass 1x terbaca 0 (mis. "1/1" terlewat sehingga "0/0" bergeser kiri) dan crop 3x membaca nilai > 0, utamakan crop 3x
            if (/(?:2|Z|4|A)\s*W\s*H/i.test(cropText) && !/Delivered\s*\/\s*Handed/i.test(cropText)) {
              for (const fhcKey of [
                "dedicated_actual_2wh",
                "dedicated_actual_4wh",
                "mitra_actual_2wh",
                "mitra_actual_4wh",
              ] as const) {
                const cVal = cropParsed.row[fhcKey];
                if (parsed.row[fhcKey] === 0 && cVal != null && cVal > 0) {
                  parsed.row[fhcKey] = cVal;
                  cropTouchKeys.add(fhcKey);
                }
              }
            }
            // Crop donut mengisolasi angka tengah ring (ring atas = Backlog, ring bawah = To Expedite) sehingga bebas noise Linehaul Trip / Aging To Buyer
            const combinedDonutMain = `${texts[idx] || ""}\n${altTexts[idx] || ""}`;
            for (const dk of ["backlog_total", "total_expedite"] as const) {
              const curVal = parsed.row[dk];
              const cropVal = cropParsed.row[dk];
              if (cropVal == null) continue;
              const donutSection = extractDonutSectionForPcts(
                combinedDonutMain,
                dk === "total_expedite" ? "To Expedite" : "Backlog"
              );
              if (!isValidDonutForPcts(cropVal, donutSection)) continue;
              // Jangan timpa angka >= 10 yang valid dengan angka < 10 hasil crop terpotong (mis. "57" -> "7")
              if (curVal != null && curVal >= 10 && cropVal < 10 && isValidDonutForPcts(curVal, donutSection)) {
                continue;
              }
              const isAuthoritativeRing =
                (dk === "total_expedite" && cropText.startsWith("To Expedite [RING]\n")) ||
                (dk === "backlog_total" && cropText.startsWith("Backlog [RING]\n") && !agreedMainKeys.has("backlog_total"));
              const replaceTruncated =
                curVal != null &&
                curVal < 10 &&
                cropVal >= 10 &&
                (!agreedMainKeys.has(dk) || String(cropVal).startsWith(String(curVal)));
              const replaceLinehaulPolluted =
                dk === "total_expedite" && hasSideBySideLinehaul && cropText.startsWith("To Expedite");
              if (isAuthoritativeRing || replaceTruncated || replaceLinehaulPolluted) {
                parsed.row[dk] = cropVal;
                cropTouchKeys.add(dk);
              }
            }
            // Bila fleet_oh_total sebelumnya terbaca < fleet_oh_volume (mustahil, mis. 13 < 103), ganti dari crop yang valid (>= Volume)
            if (
              parsed.row.fleet_oh_volume != null &&
              parsed.row.fleet_oh_total != null &&
              parsed.row.fleet_oh_total < parsed.row.fleet_oh_volume &&
              cropParsed.row.fleet_oh_total != null &&
              cropParsed.row.fleet_oh_total >= parsed.row.fleet_oh_volume
            ) {
              parsed.row.fleet_oh_total = cropParsed.row.fleet_oh_total;
              cropTouchKeys.add("fleet_oh_total");
            }
          }
          // Sama seperti crop: bila altPass punya On-hold Total valid (>= Volume) dan pass 1 menghasilkan nilai mustahil (< Volume)
          if (
            parsed.row.fleet_oh_volume != null &&
            parsed.row.fleet_oh_total != null &&
            parsed.row.fleet_oh_total < parsed.row.fleet_oh_volume &&
            altParsed.row.fleet_oh_total != null &&
            altParsed.row.fleet_oh_total >= parsed.row.fleet_oh_volume
          ) {
            parsed.row.fleet_oh_total = altParsed.row.fleet_oh_total;
            pass2OnlyKeys.add("fleet_oh_total");
          }
          for (const fhcKey of [
            "dedicated_actual_2wh",
            "kurir_plus_actual_2wh",
            "dedicated_actual_4wh",
            "mitra_actual_2wh",
            "mitra_actual_4wh",
          ] as const) {
            if (cropTouchKeys.has(fhcKey)) continue;
            const altVal = altParsed.row[fhcKey];
            if (parsed.row[fhcKey] === 0 && altVal != null && altVal > 0) {
              parsed.row[fhcKey] = altVal;
              pass2OnlyKeys.add(fhcKey);
            }
          }

          const sparseText = sparseTexts[idx] || "";
          if (sparseText) {
            const sparseParsed = parseOcrText(sparseText);
            const fhcKeys = [
              "dedicated_actual_2wh",
              "kurir_plus_actual_2wh",
              "dedicated_actual_4wh",
              "mitra_actual_2wh",
              "mitra_actual_4wh",
            ] as const;
            // Di PSM 11 (sparse), tabel Fleet Head Counts & Fleet Productivity tercampur barisnya;
            // hanya pakai fallback sparse jika seluruhnya terbaca 0 (-/-), agar angka Fleet Productivity (mis. 141/99) tidak bocor.
            if (fhcKeys.every((fk) => sparseParsed.row[fk] === 0)) {
              for (const fk of fhcKeys) applyFallback(fk, 0);
            }
          }
          applyFallback("backlog_total", extractBacklogSparse(sparseText));
          applyFallback("total_expedite", extractExpediteSparse(sparseText));
        } else {
          // Untuk halaman Parcel Sweeper, utamakan hasil crop terisolasi kartu kiri (__PS_CARD__) yang bebas sidebar, tabel resi, & pagination
          for (const cropText of extraTexts[idx] || []) {
            if (!cropText) continue;
            const cropParsed = parseOcrText(cropText);
            cropRecs.push(cropParsed.row as Record<string, unknown>);
          }
          const sparsePs = (sparseTexts[idx] ? parseOcrText(sparseTexts[idx]).row : {}) as Record<string, unknown>;
          const pickBestPsValue = (key: "parcel_sweeper_total" | "parcel_sweeper_scanned_pct") => {
            const cropVals = cropRecs
              .map((cr) => cr[key])
              .filter((v): v is number => typeof v === "number" && !isNaN(v));
            if (cropVals.length === 0) return;
            let chosen = cropVals[0];
            if (cropVals.length >= 2 && cropVals[0] !== cropVals[1]) {
              const otherReads = [pass1Snapshot[key], altRec[key], sparsePs[key]];
              const matched = cropVals.find((cv) => otherReads.includes(cv));
              if (matched !== undefined) chosen = matched;
              else if (key === "parcel_sweeper_total" && cropVals[1] > cropVals[0]) chosen = cropVals[1];
            }
            if (parsed.row[key] !== chosen) {
              parsed.row[key] = chosen;
              cropTouchKeys.add(key);
            }
          };
          pickBestPsValue("parcel_sweeper_total");
          pickBestPsValue("parcel_sweeper_scanned_pct");
        }

        const sparseText = sparseTexts[idx] || "";
        const sparseRec = (sparseText ? parseOcrText(sparseText).row : {}) as Record<string, unknown>;
        const tokenMap = tokenConfidences[idx] || {};

        // Hitung skor keyakinan akhir tiap field menggunakan seluruh bacaan (Pass 1, Pass 2, Sparse, dan seluruh Crop)
        for (const k of Object.keys(rowRec)) {
          const val = rowRec[k];
          if (val == null) continue;
          const spVal = sparseRec[k];
          const includeSparse = spVal != null && String(spVal) === String(val);
          const valStr = String(val);
          const tokenConf =
            tokenMap[valStr] ?? tokenMap[valStr.replace(/[.,]/g, "")];
          const score = computeFieldConfidenceScore(
            val,
            [
              pass1Snapshot[k],
              altRec[k],
              ...(includeSparse ? [spVal] : []),
              ...cropRecs.map((cr) => cr[k]),
            ],
            baseConf,
            {
              tokenConf,
              isCropTouch: cropTouchKeys.has(k),
              isPass2Only: pass2OnlyKeys.has(k),
              isPass1Only: pass1OnlyKeys.has(k),
            }
          );
          fieldConf[k] = score;
        }

        if (selectedCutoff === "C3") {
          if (isPs && psDates.length === 0) {
            throw new Error(
              `Tanggal Parcel Sweeper pada screenshot #${idx + 1} tidak terdeteksi. Pastikan tanggal terlihat jelas di screenshot.`
            );
          }
          const psErr = getParcelSweeperDateError(
            psDates,
            detectedDate,
            `Tanggal Parcel Sweeper pada screenshot #${idx + 1}`
          );
          if (psErr) {
            throw new Error(psErr);
          }
        }

        batches.push(parsed);
        totalConf += confidences[idx] ?? 0;
      }

      const merged = mergeOcrBatches(batches);
      const mergedRec = (merged.row || {}) as Record<string, unknown>;
      const replacedFieldConfs: Record<string, number> = {};
      for (const [k, v] of Object.entries(fieldConf)) {
        if (mergedRec[k] != null) replacedFieldConfs[k] = v;
      }
      const nextFieldConf: Record<string, number> = {
        ...(ocrRow ? fieldConfidence : {}),
        ...replacedFieldConfs,
      };
      const populatedConfs = Object.values(nextFieldConf);
      const avgConf =
        populatedConfs.length > 0
          ? Math.round(populatedConfs.reduce((sum, v) => sum + v, 0) / populatedConfs.length)
          : Math.round(totalConf / texts.length);
      setOcrConfidence(avgConf);
      setFieldConfidence((prev) => ({
        ...(ocrRow ? prev : {}),
        ...replacedFieldConfs,
      }));
      setOcrEngine("tesseract");
      mergeIntoOcrRow(merged.row || {});
      setScreenshots([]);
      toast.success("OCR selesai! Periksa dan simpan data.");
    } catch (err: unknown) {
      clearTimeout(timeoutId);
      clearInterval(timer);
      clearTimeout(stepTimeout1);
      clearTimeout(stepTimeout2);

      if (err instanceof OcrCancelledError) {
        toast("Proses OCR dibatalkan");
      } else if (err instanceof DOMException && err.name === "AbortError") {
        toast.error("Proses OCR dibatalkan atau waktu habis (timeout 90s).");
      } else {
        toast.error(err instanceof Error ? err.message : "Gagal OCR");
      }
      setPageState(ocrRow ? "preview" : "idle");
    } finally {
      abortControllerRef.current = null;
      ocrBusyRef.current = false;
      setProcessingCount(0);
    }
  };

  useEffect(() => {
    runOcrRef.current = runOcrForImages;
  });

  const handleProcessOcr = () => {
    void runOcrForImages(screenshots);
  };

  const handleCancelOcr = () => {
    cancelledRef.current = true;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    toast("Proses OCR dibatalkan");
    setPageState(ocrRow ? "preview" : "idle");
  };

  const handleUpdateRow = useCallback(
    (_: number, field: keyof ClosingData, value: string) => {
      if (field === "tanggal") {
        setDetectedDate(value);
      }
      if (NUM_FIELDS.includes(field)) {
        setManualFields((prev) => {
          if (value === "") return prev.filter((f) => f !== field);
          return prev.includes(field) ? prev : [...prev, field];
        });
      }
      setOcrRow((prev) => {
        if (!prev) return prev;
        const updated = { ...prev };
        (updated as Record<string, unknown>)[field] = NUM_FIELDS.includes(field)
          ? value === ""
            ? null
            : parseFloat(value)
          : value;
        return updated;
      });
    },
    []
  );

  const handleClosingDateChange = (val: string) => {
    if (!val) return;
    const today = todayWIB();
    if (val > today) {
      toast.error(
        `Tanggal closing tidak boleh melebihi hari ini (${formatDate(today)}).`
      );
      setDetectedDate(today);
      return;
    }
    if (val !== today && selectedCutoff !== "C3") {
      setSelectedCutoff("C3");
      toast("Tanggal selain hari ini otomatis diarahkan ke Cutoff 3 (Closing).");
    }
    setDetectedDate(val);
    setPendingData(null);
  };

  const handleSubmit = async (overwrite = false) => {
    if (!ocrRow) return;
    if (isCutoffLocked) {
      toast.error(windowStatus.reason || "Waktu pengisian cutoff sedang terkunci.");
      return;
    }
    const baseData =
      overwrite && pendingData ? pendingData : (ocrRow as ClosingData);
    const data: ClosingData = {
      ...baseData,
      nama_hub: hubName || baseData.nama_hub || "",
      tanggal: detectedDate,
      cutoff_slot: selectedCutoff,
      manual_fields: manualFields,
    };
    const notes = detectAnomalies(data, previousData, selectedCutoff);
    if (notes.length > 0) {
      toast.error(
        `Tidak bisa menyimpan: masih ada ${notes.length} catatan yang belum diperbaiki.`
      );
      return;
    }
    setPageState("saving");
    try {
      const res = await fetch("/api/closing", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ data, cutoff: selectedCutoff, overwrite }),
      });
      const json = await res.json();
      if (res.status === 409 && json.duplicate) {
        setPendingData(data);
        setOverwriteModal(true);
        setPageState("preview");
        return;
      }
      if (!res.ok) throw new Error(json.error || "Gagal menyimpan");
      localStorage.removeItem(getDraftStorageKey(selectedCutoff));
      setTodayCutoffStatus((prev) =>
        detectedDate === todayWIB() ? { ...prev, [selectedCutoff]: true } : prev
      );
      toast.success(json.message || "Data berhasil disimpan!");
      setPageState("done");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal menyimpan");
      setPageState("preview");
    }
  };

  // Shortcut Ctrl+Enter HANYA saat di Tab "closing"
  useEffect(() => {
    if (activeTab !== "closing") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key === "Enter" &&
        pageState === "preview" &&
        ocrRow &&
        !hasAnomalies &&
        !isCutoffLocked
      ) {
        e.preventDefault();
        handleSubmit(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  const handleAddMore = () => {
    setScreenshots([]);
    setPageState("preview");
    toast(
      "Paste screenshot atau teks FMS tambahan — data akan digabungkan otomatis.",
      { icon: "📋" }
    );
  };

  const handleLoadHistoryItem = (item: ClosingData) => {
    setSelectedCutoff("C3");
    setDetectedDate(item.tanggal);
    setOcrRow({ ...item, anomalies: [] });
    setManualFields(item.manual_fields || []);
    setPendingData(null);
    setPageState("preview");
    toast.success(`Data Closing tanggal ${formatDate(item.tanggal)} dimuat untuk diedit.`);
  };

  const handleReset = () => {
    setScreenshots([]);
    setOcrRow(null);
    setOcrConfidence(null);
    setFieldConfidence({});
    setOcrEngine(null);
    setManualFields([]);
    setDetectedDate(todayWIB());
    setPageState("idle");
    setPendingData(null);
    try {
      localStorage.removeItem(getDraftStorageKey(selectedCutoff));
    } catch {}
  };

  if (!authLoading && isReadOnlyAdmin) {
    return (
      <div className="min-h-screen bg-[#e8eef5] dark:bg-transparent py-12 px-4 flex items-start justify-center">
        <div className="max-w-lg w-full bg-white rounded-2xl border border-sky-200 dark:border-sky-500/35 shadow-sm p-7 text-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-sky-100 dark:bg-sky-500/20 text-sky-700 dark:text-sky-300 flex items-center justify-center mx-auto">
            <ShieldAlert className="h-6 w-6" />
          </div>
          <div className="space-y-1.5">
            <h1 className="text-lg font-extrabold text-slate-900">
              Mode View Only ({hubName || "Hub Lain"})
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              Untuk Hub <strong>{hubName || "ini"}</strong> Anda hanya memiliki akses <strong>View</strong>. Input dan edit data Closing maupun Productivity hanya dapat dilakukan di Hub milik Anda sendiri.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
            <Link href="/dashboard">
              <Button>Dashboard Closing</Button>
            </Link>
            <Link href="/productivity/weekly">
              <Button variant="outline">Weekly Productivity</Button>
            </Link>
            <Link href="/monitor-sameday">
              <Button variant="outline">Monitor STD</Button>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#e8eef5] dark:bg-transparent">
      <div className="w-full px-3 sm:px-6 py-5 space-y-6">
        {/* Header Utama Pusat Input Data — Captain's Cargo & Logbook Dock */}
        <div
          className={`relative overflow-hidden rounded-2xl px-5 py-4 border border-l-4 transition-colors duration-300 shadow-[0_8px_24px_-12px_rgba(15,23,42,0.14)] dark:shadow-[0_10px_28px_-10px_rgba(0,0,0,0.45)] ${
            activeTab === "closing"
              ? "bg-gradient-to-r from-[#fffdfb] via-[#fdf9fa] to-[#f8eef1] dark:from-[#171828] dark:via-[#1e1d32] dark:to-[#291724] border-slate-200/90 border-l-rose-600 dark:border-slate-700/80 dark:border-l-rose-400"
              : "bg-gradient-to-r from-[#fffdf9] via-[#f6fafe] to-[#ebf2fa] dark:from-[#121d2f] dark:via-[#13233b] dark:to-[#132b47] border-slate-200/90 border-l-sky-600 dark:border-slate-700/80 dark:border-l-sky-400"
          } text-slate-900 dark:text-white`}
        >
          <div
            className={`pointer-events-none absolute inset-x-0 top-0 h-[2px] ${
              activeTab === "closing"
                ? "bg-gradient-to-r from-rose-500/75 via-amber-400/60 to-transparent"
                : "bg-gradient-to-r from-sky-500/75 via-amber-400/60 to-transparent"
            }`}
          />
          <NauticalChartBackdrop variant="input" />

          <div className="relative z-10 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <CargoLogbookIcon />
              <div>
                <h1 className="text-xl font-extrabold tracking-tight text-slate-900 dark:text-white">
                  Pusat Input Data Harian
                </h1>
                <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 mt-0.5 flex items-center gap-1.5 flex-wrap font-medium">
                  <span>Hub:</span>
                  <span className="font-bold text-amber-700 dark:text-amber-300">{hubName}</span>
                  <span className="text-slate-300 dark:text-slate-600">·</span>
                  <span>
                    {activeTab === "closing"
                      ? "Logbook Harian — Closing & Parcel Sweeper"
                      : "Muatan Armada — Data Produktivitas Kurir FMS"}
                  </span>
                </p>
              </div>
            </div>

            <span
              className={`hidden sm:inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold border backdrop-blur-xs shadow-2xs ${
                activeTab === "closing"
                  ? "bg-rose-50/90 border-rose-200/80 text-rose-800 dark:bg-rose-950/50 dark:border-rose-400/35 dark:text-rose-200"
                  : "bg-sky-50/90 border-sky-200/80 text-sky-800 dark:bg-sky-950/50 dark:border-sky-400/35 dark:text-sky-200"
              }`}
            >
              {activeTab === "closing" ? "Cargo Log • Closing" : "Fleet Manifest • FMS"}
            </span>
          </div>
        </div>

        {/* Guided 2-Mode Switcher Cards (Jelas & Tidak Membingungkan) */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* Card Mode 1: Input Closing Harian */}
          <button
            type="button"
            onClick={() => switchTab("closing")}
            className={`text-left rounded-2xl p-4 border-2 border-t-[3px] transition-all cursor-pointer flex items-start gap-3.5 ${
              activeTab === "closing"
                ? "border-rose-500 border-t-rose-600 bg-gradient-to-br from-[#fff7f8] to-[#fdebed] dark:from-[#261421] dark:to-[#1e1b2e] shadow-md ring-2 ring-rose-500/20"
                : "border-slate-300/80 dark:border-slate-700/80 border-t-rose-300 dark:border-t-slate-600 bg-white/95 hover:border-rose-300 hover:bg-gray-50/60"
            }`}
          >
          <div
            className={`w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0 font-bold text-sm transition-colors ${
              activeTab === "closing"
                ? "bg-red-600 text-white shadow-sm"
                : "bg-gray-100 text-gray-600"
            }`}
          >
            <ScanText className="h-5 w-5" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <span
                className={`text-sm font-bold ${
                  activeTab === "closing" ? "text-red-900" : "text-gray-800"
                }`}
              >
                1. Input Closing Harian
              </span>
              {isTodayClosingSaved ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200">
                  ✓ Sudah Diinput
                </span>
              ) : ocrRow ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800 border border-amber-200">
                  Sedang Diedit
                </span>
              ) : (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-gray-100 text-gray-500">
                  Langkah 1
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500 mt-1">
              Copy-Paste teks (<kbd className="px-1 bg-white border rounded">Ctrl+V</kbd>) atau
              Screenshot halaman FMS &amp; Parcel Sweeper
            </p>
          </div>
        </button>

        {/* Card Mode 2: Input Productivity Kurir */}
        <button
          type="button"
          onClick={() => switchTab("productivity")}
          className={`text-left rounded-2xl p-4 border-2 border-t-[3px] transition-all cursor-pointer flex items-start gap-3.5 ${
            activeTab === "productivity"
              ? "border-blue-500 border-t-blue-600 bg-gradient-to-br from-[#f5f9ff] to-[#e7f0fe] dark:from-[#122244] dark:to-[#172a54] shadow-md ring-2 ring-blue-500/20"
              : "border-slate-300/80 dark:border-slate-700/80 border-t-blue-300 dark:border-t-slate-600 bg-white/95 hover:border-blue-300 hover:bg-gray-50/60"
          }`}
        >
          <div
            className={`w-11 h-11 rounded-xl flex items-center justify-center flex-shrink-0 font-bold text-sm transition-colors ${
              activeTab === "productivity"
                ? "bg-blue-600 text-white shadow-sm"
                : "bg-gray-100 text-gray-600"
            }`}
          >
            <FileSpreadsheet className="h-5 w-5" />
          </div>
          <div className="flex-1 min-w-0">
            <div className="flex items-center justify-between gap-2">
              <span
                className={`text-sm font-bold ${
                  activeTab === "productivity"
                    ? "text-blue-900"
                    : "text-gray-800"
                }`}
              >
                2. Input Productivity Kurir
              </span>
              {prodStatus.isDone ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-emerald-100 text-emerald-800 border border-emerald-200">
                  ✓ Berhasil Disimpan
                </span>
              ) : prodStatus.rowCount > 0 ? (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-semibold bg-blue-100 text-blue-800 border border-blue-200">
                  {prodStatus.rowCount} Kurir Siap Simpan
                </span>
              ) : (
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-gray-100 text-gray-500">
                  Langkah 2
                </span>
              )}
            </div>
            <p className="text-xs text-gray-500 mt-1">
              Upload file <strong>Excel (.xlsx)</strong> atau{" "}
              <strong>CSV</strong> hasil export FMS (Harian / Susulan)
            </p>
          </div>
        </button>
      </div>

      {/* ============================================================ */}
      {/* TAB 1: INPUT CLOSING HARIAN                                  */}
      {/* ============================================================ */}
      <div className={activeTab === "closing" ? "space-y-6" : "hidden"}>
        {/* Done */}
        {pageState === "done" ? (
          <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-12 text-center">
            <div className="flex justify-center mb-4">
              <div className="w-16 h-16 bg-green-100 rounded-full flex items-center justify-center">
                <CheckCircle2 className="h-8 w-8 text-green-600" />
              </div>
            </div>
            <h2 className="text-xl font-bold text-gray-900 mb-2">
              Data {activeCutoffCfg.label} Berhasil Disimpan!
            </h2>
            <p className="text-gray-500 mb-6">
              Data {activeCutoffCfg.label} <strong>{hubName}</strong> tanggal{" "}
              <strong>{formatDate(detectedDate)}</strong> tersimpan.
            </p>
            <div className="flex flex-wrap justify-center gap-3">
              <Button variant="outline" onClick={handleReset}>
                <Upload className="h-4 w-4" /> Input {activeCutoffCfg.shortLabel} Baru
              </Button>
              <Link href={`/dashboard?cutoff=${selectedCutoff}`}>
                <Button variant="outline">Lihat Dashboard {activeCutoffCfg.shortLabel}</Button>
              </Link>
              {selectedCutoff === "C3" && (
                <Button
                  onClick={() => switchTab("productivity")}
                  className="bg-blue-600 hover:bg-blue-700 text-white"
                >
                  Lanjut ke Input Productivity Kurir
                  <ArrowRight className="h-4 w-4" />
                </Button>
              )}
            </div>
          </div>
        ) : (
          <>
            {/* Selector 3 Cutoff Time (Strict Lock pada C1 & C2, Bebas pada C3) */}
            <div className="bg-white rounded-2xl border border-slate-300/75 dark:border-slate-700/80 border-t-[3px] border-t-amber-500 dark:border-t-amber-400 shadow-sm p-4">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                <div className="flex items-center gap-2">
                  <Clock className="h-4 w-4 text-amber-600 dark:text-amber-300" />
                  <h2 className="text-xs sm:text-sm font-extrabold uppercase tracking-wider text-slate-800 dark:text-slate-100">
                    Pilih Periode Cutoff Report
                  </h2>
                </div>
                <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                  C1 &amp; C2 terkunci otomatis di luar jadwal WIB · C3 bebas diisi sesuai tanggal
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {CUTOFF_SLOTS.map((slot) => {
                  const cfg = CUTOFF_CONFIG[slot];
                  const isActive = selectedCutoff === slot;
                  const slotStatus = getCutoffWindowStatus(slot, todayWIB(), nowTick);
                  const isSubmittedToday = todayCutoffStatus[slot];
                  const isPastDateDisabled = detectedDate !== todayWIB() && slot !== "C3";

                  return (
                    <button
                      key={slot}
                      type="button"
                      onClick={() => handleSelectCutoff(slot)}
                      title={
                        isPastDateDisabled
                          ? `${cfg.label} hanya untuk Hari H (klik untuk kembali ke hari ini)`
                          : `${cfg.label} (${cfg.windowLabel})`
                      }
                      className={`text-left rounded-xl border-2 p-3 transition-all cursor-pointer flex flex-col justify-between gap-2 ${
                        isActive
                          ? "border-rose-500 bg-rose-50/70 dark:bg-rose-950/35 dark:border-rose-400 shadow-sm ring-2 ring-rose-500/15"
                          : "border-slate-200 dark:border-slate-700/80 bg-slate-50/60 dark:bg-slate-900/40 hover:border-slate-300 dark:hover:border-slate-600"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span
                          className={`text-sm font-extrabold ${
                            isActive ? "text-rose-900 dark:text-rose-100" : "text-slate-800 dark:text-slate-100"
                          }`}
                        >
                          {cfg.label}
                        </span>
                        <div className="flex items-center gap-1 flex-wrap justify-end">
                          {isSubmittedToday && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200 dark:bg-emerald-500/20 dark:text-emerald-300 dark:border-emerald-400/35">
                              ✓ Sudah Diinput
                            </span>
                          )}
                          {slot !== "C3" ? (
                            slotStatus.isOpen ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-100 text-sky-800 border border-sky-200 dark:bg-sky-500/20 dark:text-sky-200 dark:border-sky-400/35 tabular-nums">
                                <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" />
                                Buka · {formatDurationHms(slotStatus.remainingSec ?? 0).mm}:
                                {formatDurationHms(slotStatus.remainingSec ?? 0).ss}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200/80 text-slate-700 border border-slate-300 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-600">
                                <Lock className="h-2.5 w-2.5" />
                                Terkunci
                              </span>
                            )
                          ) : (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-200 dark:bg-amber-500/20 dark:text-amber-300 dark:border-amber-400/35">
                              {slotStatus.isLiveWindow ? "● Jadwal Live" : "Bebas Tanggal"}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
                        <span className="font-semibold">{cfg.badgeLabel}</span>
                        <span>
                          {slot === "C3"
                            ? "Wajib Lengkap (17 Kolom)"
                            : "In Hub, Fleet, Backlog, Expedite"}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Pemilih Tanggal Closing */}
            <div className="bg-white rounded-2xl border border-slate-300/75 dark:border-slate-700/80 border-l-4 border-l-rose-600 dark:border-l-rose-500 shadow-sm p-4 sm:px-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-xl bg-rose-100/90 dark:bg-rose-900/40 flex items-center justify-center flex-shrink-0 mt-0.5 ring-1 ring-rose-200 dark:ring-rose-700/50">
                  <Calendar className="h-5 w-5 text-rose-600 dark:text-rose-400" />
                </div>
                <div className="text-xs">
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor="closing-date-picker"
                      className="font-bold text-sm sm:text-base text-gray-900"
                    >
                      Tanggal {activeCutoffCfg.shortLabel}:
                    </label>
                    <span className="inline-flex items-center px-2.5 py-0.5 rounded-lg text-sm font-extrabold bg-rose-100 text-rose-800 border border-rose-200 tabular-nums">
                      {formatDate(detectedDate)}
                    </span>
                    {selectedCutoff !== "C3" ? (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-sky-100 text-sky-800 border border-sky-200">
                        Khusus Hari H ({activeCutoffCfg.badgeLabel})
                      </span>
                    ) : (
                      detectedDate !== todayWIB() && (
                        <span className="px-2 py-0.5 rounded-full text-[11px] font-semibold bg-amber-100 text-amber-800 border border-amber-200">
                          Tanggal Lain / Susulan
                        </span>
                      )
                    )}
                  </div>
                  <p className="text-gray-500 mt-1">
                    {selectedCutoff === "C3"
                      ? "Default hari ini. Ubah tanggal jika ingin menginput atau memperbaiki closing tanggal sebelumnya."
                      : "Cutoff 1 & 2 hanya dapat diisi untuk hari ini pada jam jadwal WIB yang ditentukan."}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2.5 flex-shrink-0">
                {selectedCutoff === "C3" && detectedDate !== todayWIB() && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => handleClosingDateChange(todayWIB())}
                  >
                    Hari Ini
                  </Button>
                )}
                <div className="rounded-xl bg-gradient-to-r from-rose-100/90 via-amber-100/70 to-rose-100/90 dark:from-rose-900/50 dark:via-amber-900/30 dark:to-rose-900/50 p-1 border-2 border-rose-500/80 dark:border-rose-400/75 shadow-sm ring-2 ring-rose-500/15">
                  <input
                    id="closing-date-picker"
                    type="date"
                    value={detectedDate}
                    max={todayWIB()}
                    disabled={selectedCutoff !== "C3"}
                    onChange={(e) => handleClosingDateChange(e.target.value)}
                    className="px-4 py-2 text-base sm:text-lg font-extrabold tracking-wide rounded-lg border-0 bg-white text-rose-950 focus:outline-none focus:ring-2 focus:ring-rose-500 cursor-pointer tabular-nums disabled:opacity-65 disabled:cursor-not-allowed"
                  />
                </div>
              </div>
            </div>

            {isCutoffLocked ? (
              <div className="bg-white rounded-2xl border border-rose-200 dark:border-rose-500/35 border-t-[3px] border-t-rose-500 shadow-sm p-8 text-center space-y-4">
                <div className="w-14 h-14 rounded-2xl bg-rose-50 dark:bg-rose-950/50 border border-rose-200 dark:border-rose-500/35 text-rose-600 dark:text-rose-300 flex items-center justify-center mx-auto">
                  <Lock className="h-7 w-7" />
                </div>
                <div className="max-w-lg mx-auto space-y-1.5">
                  <div className="flex items-center justify-center gap-2 flex-wrap">
                    <h2 className="text-lg font-extrabold text-slate-900 dark:text-white">
                      {activeCutoffCfg.label} Sedang Terkunci (Strict Lock)
                    </h2>
                    {todayCutoffStatus[selectedCutoff] && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">
                        ✓ Sudah Diinput Hari Ini
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
                    {windowStatus.reason}
                  </p>
                  {windowStatus.opensInSec !== null && (
                    <p className="text-sm font-mono font-extrabold text-sky-700 dark:text-sky-300 pt-1 tabular-nums">
                      Dibuka dalam {formatDurationHms(windowStatus.opensInSec).text}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
                  <Button
                    type="button"
                    onClick={() => handleSelectCutoff("C3")}
                  >
                    Isi Cutoff 3 (Closing)
                    <ArrowRight className="h-4 w-4" />
                  </Button>
                  <Link href={`/dashboard?cutoff=${selectedCutoff}`}>
                    <Button type="button" variant="outline">
                      Lihat Dashboard {activeCutoffCfg.shortLabel}
                    </Button>
                  </Link>
                </div>
              </div>
            ) : (
              <>
            {/* Step 1 — Screenshot zone */}
            <div className="bg-white rounded-2xl border border-slate-300/75 dark:border-slate-700/80 border-t-[3px] border-t-rose-600 dark:border-t-rose-500 shadow-sm p-6">
              <div className="flex items-center gap-2 mb-4">
                <span className="w-6 h-6 bg-red-600 text-white text-xs font-bold rounded-full flex items-center justify-center">
                  1
                </span>
                <h2 className="text-base font-semibold text-gray-800">
                  Paste Teks atau Screenshot FMS ({activeCutoffCfg.label})
                </h2>
                <span className="text-xs text-gray-400 ml-auto">
                  {selectedCutoff === "C3"
                    ? "Bisa gabungkan beberapa kali paste (Operation Progress + Ringkasan Hub + Parcel Sweeper)"
                    : "Cukup gabungkan In Hub & Fleet Status + Backlog & To Expedite"}
                </span>
              </div>
              <OcrExampleGuide cutoff={selectedCutoff} />
              <ScreenshotZone
                screenshots={screenshots}
                onAdd={(b) => setScreenshots((p) => [...p, b])}
                onRemove={(i) =>
                  setScreenshots((p) => p.filter((_, j) => j !== i))
                }
              />
              {screenshots.length > 0 &&
                (pageState === "idle" || pageState === "preview") && (
                  <div className="mt-4 flex justify-end">
                    <Button onClick={handleProcessOcr} loading={isProcessing}>
                      <ScanText className="h-4 w-4" />
                      Proses OCR ({screenshots.length} screenshot)
                    </Button>
                  </div>
                )}
            </div>

            {/* Processing */}
            {pageState === "processing" && (
              <div className="bg-white rounded-2xl border border-gray-200 shadow-sm p-8 text-center max-w-md mx-auto my-4 animate-in fade-in zoom-in-95 duration-200">
                <div className="relative inline-flex items-center justify-center mb-3">
                  <div className="w-14 h-14 rounded-full bg-red-50 border border-red-200 flex items-center justify-center animate-spin">
                    <Loader2 className="h-7 w-7 text-red-600" />
                  </div>
                  <ScanText className="h-5 w-5 text-red-500 absolute" />
                </div>
                <h3 className="text-gray-900 font-semibold text-base">Memproses OCR Cepat...</h3>
                <p className="text-xs font-medium text-red-600 mt-1">{ocrStep}</p>
                <div className="mt-3 flex items-center justify-center gap-3 text-xs text-gray-500 bg-gray-50 rounded-full py-1.5 px-4 w-fit mx-auto border border-gray-100">
                  <span className="flex items-center gap-1 font-mono text-gray-700">
                    <Clock className="h-3.5 w-3.5 text-gray-400" /> {ocrElapsed}s
                  </span>
                  <span>•</span>
                  <span>{processingCount || screenshots.length} screenshot</span>
                </div>
                <div className="mt-5">
                  <button
                    type="button"
                    onClick={handleCancelOcr}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-gray-600 bg-gray-100 hover:bg-gray-200 hover:text-red-600 rounded-lg transition-colors cursor-pointer"
                  >
                    <XCircle className="h-3.5 w-3.5 text-gray-500" />
                    Batalkan Proses
                  </button>
                </div>
              </div>
            )}

            {/* Step 2 — Preview & simpan */}
            {(pageState === "preview" || pageState === "saving") && ocrRow && (
              <div className="bg-white rounded-2xl border border-slate-300/75 dark:border-slate-700/80 border-t-[3px] border-t-rose-600 dark:border-t-rose-500 shadow-sm p-6">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
                  <div className="flex items-center gap-2">
                    <span className="w-6 h-6 bg-red-600 text-white text-xs font-bold rounded-full flex items-center justify-center">
                      2
                    </span>
                    <h2 className="text-base font-semibold text-gray-800">
                      Verifikasi &amp; Simpan Closing
                    </h2>
                    {ocrConfidence !== null && (
                      <span
                        className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                          ocrConfidence >= 80
                            ? "bg-green-100 text-green-700"
                            : "bg-amber-100 text-amber-700"
                        }`}
                      >
                        Keyakinan OCR: {ocrConfidence}%
                      </span>
                    )}
                    {ocrEngine && (
                      <span
                        className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                          ocrEngine === "paddle"
                            ? "bg-blue-100 text-blue-700"
                            : "bg-gray-200 text-gray-700"
                        }`}
                      >
                        Mesin: {ocrEngine === "paddle" ? "PaddleOCR" : "Tesseract"}
                      </span>
                    )}
                  </div>
                  <label className="flex items-center gap-2 text-sm text-gray-500">
                    <span>Tanggal:</span>
                    <input
                      type="date"
                      value={detectedDate}
                      max={todayWIB()}
                      disabled={selectedCutoff !== "C3"}
                      onChange={(e) => handleClosingDateChange(e.target.value)}
                      className="px-2.5 py-1 text-sm font-semibold rounded-lg border border-gray-300 bg-white text-gray-800 focus:outline-none focus:ring-2 focus:ring-red-400 disabled:opacity-65"
                    />
                  </label>
                </div>

                <OcrPreviewTable
                  rows={[ocrRow]}
                  onUpdate={handleUpdateRow}
                  previousData={previousData}
                  fieldConfidence={fieldConfidence}
                  manualFields={manualFields}
                  cutoff={selectedCutoff}
                />

                <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-gray-100 pt-4">
                  <div className="flex gap-2">
                    <Button variant="outline" onClick={handleReset}>
                      Ulangi dari Awal
                    </Button>
                    <Button variant="ghost" onClick={handleAddMore}>
                      <Plus className="h-4 w-4" /> Bersihkan Gambar &amp; Tambah
                      Lagi
                    </Button>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-xs text-gray-400 hidden sm:inline">
                      Pintasan:{" "}
                      <kbd className="px-1.5 py-0.5 bg-gray-100 border rounded">
                        Ctrl+Enter
                      </kbd>
                    </span>
                    <Button
                      onClick={() => handleSubmit(false)}
                      loading={isSaving}
                      disabled={hasAnomalies || isSaving || isCutoffLocked}
                      title={
                        isCutoffLocked
                          ? windowStatus.reason || "Cutoff terkunci"
                          : hasAnomalies
                          ? `Lengkapi ${activeAnomalies.length} catatan terlebih dahulu`
                          : undefined
                      }
                    >
                      <CheckCircle2 className="h-4 w-4" />
                      Simpan Data {activeCutoffCfg.shortLabel}
                    </Button>
                  </div>
                </div>
              </div>
            )}
              </>
            )}

            {/* Riwayat Singkat 7 Hari Terakhir Hub Ini */}
            {recentHistory.length > 0 && (
              <div className="bg-white rounded-2xl border border-slate-300/75 dark:border-slate-700/80 border-t-[3px] border-t-slate-700 dark:border-t-slate-500 shadow-sm p-5">
                <div className="flex items-center justify-between mb-3">
                  <div className="flex items-center gap-2">
                    <History className="h-4 w-4 text-gray-500" />
                    <h3 className="text-sm font-semibold text-gray-800">
                      Riwayat Closing Terakhir ({hubName})
                    </h3>
                  </div>
                  <span className="text-xs text-gray-400">
                    Klik salah satu tanggal untuk memuat &amp; mengedit ulang
                  </span>
                </div>
                <div className="flex flex-wrap gap-2">
                  {recentHistory.map((item, idx) => {
                    const isTodayItem = item.tanggal === todayWIB();
                    return (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => handleLoadHistoryItem(item)}
                        title="Klik untuk memuat & mengedit data tanggal ini"
                        className={`px-3 py-2 rounded-xl border text-left text-xs transition-colors cursor-pointer ${
                          isTodayItem
                            ? "border-red-300 bg-red-50 text-red-800 hover:bg-red-100"
                            : "border-gray-200 bg-gray-50 text-gray-700 hover:bg-gray-100 hover:border-gray-300"
                        }`}
                      >
                        <p className="font-semibold">
                          {formatDate(item.tanggal)}
                        </p>
                        <p className="text-gray-500">
                          Delivered: <strong>{item.fleet_delivered ?? "-"}</strong>{" "}
                          · Backlog: <strong>{item.backlog_total ?? "-"}</strong>
                        </p>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        )}

        {/* Modal overwrite Closing */}
        <Modal
          open={overwriteModal}
          onOpenChange={setOverwriteModal}
          title="Data Sudah Ada"
          description={`Data ${activeCutoffCfg.label} ${hubName} untuk tanggal ${formatDate(
            detectedDate
          )} sudah ada. Timpa data lama?`}
        >
          <div className="flex gap-3 mt-4">
            <Button
              variant="outline"
              className="flex-1"
              onClick={() => {
                setOverwriteModal(false);
                setPendingData(null);
              }}
            >
              Batal
            </Button>
            <Button
              className="flex-1"
              onClick={() => {
                setOverwriteModal(false);
                handleSubmit(true);
              }}
            >
              Ya, Timpa
            </Button>
          </div>
        </Modal>
      </div>

      {/* ============================================================ */}
      {/* TAB 2: INPUT PRODUCTIVITY KURIR                              */}
      {/* ============================================================ */}
      <div className={activeTab === "productivity" ? "block" : "hidden"}>
        <ProductivityInputSection
          onStatusChange={setProdStatus}
          onSwitchToClosing={() => switchTab("closing")}
        />
      </div>
      </div>
    </div>
  );
}

export default function InputPage() {
  return (
    <Suspense
      fallback={
        <div className="p-8 text-center text-gray-400">Memuat halaman...</div>
      }
    >
      <UnifiedInputContent />
    </Suspense>
  );
}
