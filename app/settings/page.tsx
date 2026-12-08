"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import toast from "react-hot-toast";
import {
  AlertTriangle,
  Archive,
  BellRing,
  Building2,
  CheckCircle,
  Clock,
  Copy,
  Eye,
  FileBarChart2,
  KeyRound,
  Save,
  Send,
  Settings,
  ShieldAlert,
  TrendingUp,
} from "lucide-react";
import { CutoffSlot } from "@/types/closing";

export default function SettingsPage() {
  const { isLoading: authLoading, isOwnerAdmin } = useAuth();

  const [webhookUrl, setWebhookUrl] = useState("");
  const [updatedAt, setUpdatedAt] = useState("");
  const [updatedBy, setUpdatedBy] = useState("");
  const [stdWebhookUrl, setStdWebhookUrl] = useState("");
  const [stdUpdatedAt, setStdUpdatedAt] = useState("");
  const [stdUpdatedBy, setStdUpdatedBy] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [testingTarget, setTestingTarget] = useState<"closing" | "std" | null>(null);
  const [runningCron, setRunningCron] = useState<string | null>(null);
  const [sokoCutoff, setSokoCutoff] = useState<CutoffSlot>("C1");
  const [lastArchiveSummary, setLastArchiveSummary] = useState<{
    today?: string;
    cutoffDate?: string;
    totalArchived?: number;
    archivedSheets?: number;
    updatedAt?: string;
  } | null>(null);
  const [cronPreview, setCronPreview] = useState<{
    title: string;
    text: string;
    imageDataUrl?: string;
  } | null>(null);
  const [statusBanner, setStatusBanner] = useState<{
    type: "success" | "error";
    msg: string;
  } | null>(null);

  const gasScheduleSnippet = `// Jalankan fungsi setupSeatalkScheduleTriggers() sekali di Google Apps Script
// agar jadwal berjalan pada 10:05 (Summary C1), 15:05 (Summary C2), 23:19 (cadangan Confirm C3),
// 23:20 (Reminder), 00:05 (Daily Summary), & 09:00 WIB (Monitor STD) (zona Asia/Jakarta).
// Catatan: Auto Confirm Soko Hub C1, C2, & C3 dijalankan OTOMATIS tepat setelah script autofill
// (/api/closing/auto-upload) selesai mengisi data pada masing-masing window cutoff.
const CLOSING_LM_URL = "https://closinglm.vercel.app";
const CLOSING_LM_API_KEY = "spx-soko-jtt08-secure-2026";

function runSeaTalkAutoConfirmSoko2319() {
  const res = UrlFetchApp.fetch(CLOSING_LM_URL + "/api/cron/auto-confirm-soko?cutoff=C3", {
    method: "POST",
    headers: { "x-api-key": CLOSING_LM_API_KEY },
    muteHttpExceptions: true,
  });
  Logger.log("Auto Confirm Soko 23:19 (" + res.getResponseCode() + "): " + res.getContentText());
}

function runSeaTalkCutoffSummary1005() {
  const res = UrlFetchApp.fetch(CLOSING_LM_URL + "/api/cron/cutoff-summary?cutoff=C1", {
    method: "POST",
    headers: { "x-api-key": CLOSING_LM_API_KEY },
    muteHttpExceptions: true,
  });
  Logger.log("Summary Cutoff 1 10:05 (" + res.getResponseCode() + "): " + res.getContentText());
}

function runSeaTalkCutoffSummary1505() {
  const res = UrlFetchApp.fetch(CLOSING_LM_URL + "/api/cron/cutoff-summary?cutoff=C2", {
    method: "POST",
    headers: { "x-api-key": CLOSING_LM_API_KEY },
    muteHttpExceptions: true,
  });
  Logger.log("Summary Cutoff 2 15:05 (" + res.getResponseCode() + "): " + res.getContentText());
}

function runSeaTalkReminder2320() {
  const res = UrlFetchApp.fetch(CLOSING_LM_URL + "/api/cron/reminder-closing", {
    method: "POST",
    headers: { "x-api-key": CLOSING_LM_API_KEY },
    muteHttpExceptions: true,
  });
  Logger.log("Reminder 23:20 (" + res.getResponseCode() + "): " + res.getContentText());
}

function runSeaTalkSummary0005() {
  const res = UrlFetchApp.fetch(CLOSING_LM_URL + "/api/cron/daily-summary", {
    method: "POST",
    headers: { "x-api-key": CLOSING_LM_API_KEY },
    muteHttpExceptions: true,
  });
  Logger.log("Summary 00:05 (" + res.getResponseCode() + "): " + res.getContentText());
}

function runSeaTalkStd0900() {
  const res = UrlFetchApp.fetch(CLOSING_LM_URL + "/api/cron/std-report", {
    method: "POST",
    headers: { "x-api-key": CLOSING_LM_API_KEY },
    muteHttpExceptions: true,
  });
  Logger.log("Monitor STD 09:00 (" + res.getResponseCode() + "): " + res.getContentText());
}

function runAutoArchive0100() {
  const res = UrlFetchApp.fetch(CLOSING_LM_URL + "/api/cron/archive", {
    method: "POST",
    headers: { "x-api-key": CLOSING_LM_API_KEY },
    muteHttpExceptions: true,
  });
  Logger.log("Auto Archive 01:00 (" + res.getResponseCode() + "): " + res.getContentText());
}

function setupSeatalkScheduleTriggers() {
  ScriptApp.getProjectTriggers().forEach((t) => {
    const fn = t.getHandlerFunction();
    if (
      fn === "runSeaTalkAutoConfirmSoko0805" ||
      fn === "runSeaTalkAutoConfirmSoko1230" ||
      fn === "runSeaTalkAutoConfirmSoko2319" ||
      fn === "runSeaTalkCutoffSummary1005" ||
      fn === "runSeaTalkCutoffSummary1405" ||
      fn === "runSeaTalkCutoffSummary1505" ||
      fn === "runSeaTalkReminder2320" ||
      fn === "runSeaTalkSummary0005" ||
      fn === "runSeaTalkStd0900" ||
      fn === "runAutoArchive0100"
    ) {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger("runSeaTalkCutoffSummary1005")
    .timeBased().atHour(10).nearMinute(5).everyDays(1).inTimezone("Asia/Jakarta").create();
  ScriptApp.newTrigger("runSeaTalkCutoffSummary1505")
    .timeBased().atHour(15).nearMinute(5).everyDays(1).inTimezone("Asia/Jakarta").create();
  ScriptApp.newTrigger("runSeaTalkAutoConfirmSoko2319")
    .timeBased().atHour(23).nearMinute(19).everyDays(1).inTimezone("Asia/Jakarta").create();
  ScriptApp.newTrigger("runSeaTalkReminder2320")
    .timeBased().atHour(23).nearMinute(20).everyDays(1).inTimezone("Asia/Jakarta").create();
  ScriptApp.newTrigger("runSeaTalkSummary0005")
    .timeBased().atHour(0).nearMinute(5).everyDays(1).inTimezone("Asia/Jakarta").create();
  ScriptApp.newTrigger("runSeaTalkStd0900")
    .timeBased().atHour(9).nearMinute(0).everyDays(1).inTimezone("Asia/Jakarta").create();
  ScriptApp.newTrigger("runAutoArchive0100")
    .timeBased().atHour(1).nearMinute(0).everyDays(1).inTimezone("Asia/Jakarta").create();
  Logger.log("Trigger SeaTalk & Auto Arsip berhasil dibuat!");
}`;

  const handleRunCronJob = async (
    endpoint:
      | "auto-confirm-soko"
      | "cutoff-summary"
      | "reminder-closing"
      | "daily-summary"
      | "std-report"
      | "archive",
    dryRun: boolean
  ) => {
    const key = `${endpoint}-${dryRun ? "preview" : "send"}`;
    setRunningCron(key);
    try {
      const qs =
        (dryRun ? "?dryRun=1" : "?force=1") +
        (endpoint === "auto-confirm-soko" ? `&cutoff=${sokoCutoff}` : "") +
        (endpoint === "cutoff-summary"
          ? `&cutoff=${sokoCutoff === "C2" ? "C2" : "C1"}`
          : "");
      const res = await fetch(`/api/cron/${endpoint}${qs}`, { method: "POST" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Gagal menjalankan jadwal");
      if (json.preview) {
        const sokoSlotText =
          sokoCutoff === "C1"
            ? "Cutoff 1 (08:00–10:00 WIB)"
            : sokoCutoff === "C2"
            ? "Cutoff 2 (12:00–15:00 WIB)"
            : "Closing (23:19 WIB)";
        const previewTitle =
          endpoint === "auto-confirm-soko"
            ? `Preview Auto Confirm Soko — ${sokoSlotText} (${json.targetDate})`
            : endpoint === "cutoff-summary"
            ? `Preview Summary ${sokoCutoff === "C2" ? "Cutoff 2 (15:05)" : "Cutoff 1 (10:05)"} (${json.targetDate})`
            : endpoint === "reminder-closing"
            ? `Preview Reminder 23:20 WIB (${json.targetDate})`
            : endpoint === "daily-summary"
            ? `Preview Daily Summary 00:05 WIB (${json.targetDate})`
            : endpoint === "archive"
            ? `Preview Auto Arsip (> 2 Bulan, sebelum ${json.cutoffDate})`
            : `Preview Monitor STD 09:00 WIB (${json.reportDate || json.targetDate})`;
        setCronPreview({
          title: previewTitle,
          text: json.preview,
          imageDataUrl: json.previewImageDataUrl,
        });
      }
      if (json.blocked) {
        const reason = Array.isArray(json.issues) && json.issues.length > 0
          ? json.issues.join(" ")
          : "Data Soko Hub belum lengkap.";
        if (dryRun) {
          toast.error(`Preview dimuat (belum siap kirim): ${reason}`, { duration: 5000 });
        } else {
          toast.error(`Pengiriman diblokir: ${reason}`, { duration: 5000 });
        }
        return;
      }
      if (endpoint === "archive" && !dryRun) {
        setLastArchiveSummary({
          today: json.today,
          cutoffDate: json.cutoffDate,
          totalArchived: json.totalArchived,
          archivedSheets: json.archivedSheets,
          updatedAt: json.updatedAt,
        });
      }
      toast.success(
        dryRun
          ? "Preview berhasil dimuat."
          : endpoint === "archive"
          ? `Arsip selesai: ${json.totalArchived || 0} baris dipindahkan dari ${json.archivedSheets || 0} sheet.`
          : endpoint === "auto-confirm-soko"
          ? `Confirm Soko Hub (${sokoCutoff}) berhasil dikirim ke SeaTalk!`
          : endpoint === "daily-summary" || endpoint === "std-report"
          ? "Gambar report & caption berhasil dikirim ke SeaTalk!"
          : `Pesan berhasil dikirim ke SeaTalk (${json.mentionedCount || 0} PIC tercantum)!`
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal memproses request");
    } finally {
      setRunningCron(null);
    }
  };

  const loadSettings = useCallback(async () => {
    setIsLoading(true);
    try {
      const res = await fetch("/api/settings");
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Gagal memuat pengaturan");
      setWebhookUrl(json.settings?.seatalk_webhook_url || "");
      setUpdatedAt(json.settings?.updated_at || "");
      setUpdatedBy(json.settings?.updated_by || "");
      setStdWebhookUrl(json.settings?.seatalk_std_webhook_url || "");
      setStdUpdatedAt(json.settings?.std_updated_at || "");
      setStdUpdatedBy(json.settings?.std_updated_by || "");
      setLastArchiveSummary(json.settings?.last_auto_archive_summary || null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Gagal memuat pengaturan");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!authLoading && isOwnerAdmin) {
      loadSettings();
    } else if (!authLoading) {
      setIsLoading(false);
    }
  }, [authLoading, isOwnerAdmin, loadSettings]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSaving(true);
    setStatusBanner(null);

    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          seatalk_webhook_url: webhookUrl.trim(),
          seatalk_std_webhook_url: stdWebhookUrl.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Gagal menyimpan settings");

      setWebhookUrl(json.settings?.seatalk_webhook_url || "");
      setUpdatedAt(json.settings?.updated_at || "");
      setUpdatedBy(json.settings?.updated_by || "");
      setStdWebhookUrl(json.settings?.seatalk_std_webhook_url || "");
      setStdUpdatedAt(json.settings?.std_updated_at || "");
      setStdUpdatedBy(json.settings?.std_updated_by || "");
      setLastArchiveSummary(json.settings?.last_auto_archive_summary || null);
      setStatusBanner({
        type: "success",
        msg: json.message || "Pengaturan berhasil disimpan.",
      });
      toast.success(json.message || "Pengaturan disimpan!");
    } catch (err) {
      setStatusBanner({
        type: "error",
        msg: err instanceof Error ? err.message : "Gagal menyimpan settings",
      });
    } finally {
      setIsSaving(false);
    }
  };

  const handleTestWebhook = async (target: "closing" | "std") => {
    const candidate = target === "std" ? stdWebhookUrl.trim() : webhookUrl.trim();
    if (!candidate) {
      toast.error(
        target === "std"
          ? "Masukkan URL Webhook SeaTalk Monitor STD terlebih dahulu."
          : "Masukkan URL Webhook SeaTalk Closing terlebih dahulu."
      );
      return;
    }
    setTestingTarget(target);
    setStatusBanner(null);
    try {
      const res = await fetch("/api/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target,
          seatalk_webhook_url: candidate,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Test webhook gagal");

      setStatusBanner({
        type: "success",
        msg: json.message || "Pesan test berhasil dikirim ke SeaTalk!",
      });
      toast.success(json.message || "Test pesan terkirim ke SeaTalk!");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Test webhook gagal";
      setStatusBanner({ type: "error", msg });
      toast.error(msg);
    } finally {
      setTestingTarget(null);
    }
  };

  if (!authLoading && !isOwnerAdmin) {
    return (
      <div className="w-full px-3 sm:px-6 py-8">
        <div className="max-w-xl mx-auto bg-white rounded-xl border border-red-200 p-6 text-center space-y-2 shadow-sm">
          <ShieldAlert className="h-8 w-8 text-red-500 mx-auto" />
          <h1 className="text-lg font-bold text-gray-900">Akses Terbatas</h1>
          <p className="text-sm text-gray-500">
            Halaman Settings hanya dapat diakses oleh akun Owner.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full px-3 sm:px-6 py-5 space-y-5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-emerald-100 rounded-xl flex items-center justify-center">
            <Settings className="h-5 w-5 text-emerald-700 dark:text-emerald-300" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-bold text-gray-900">Settings</h1>
              <Badge variant="green">Owner Only</Badge>
            </div>
            <p className="text-sm text-gray-500">
              Konfigurasi integrasi Webhook Group SeaTalk untuk laporan Closing LM &amp; Monitor STD
            </p>
          </div>
        </div>
      </div>

      {/* Layout Penuh 2 Kolom di Desktop agar seimbang kiri-kanan */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Kolom Kiri (5/12): Konfigurasi Webhook SeaTalk */}
        <div className="xl:col-span-5 bg-white rounded-2xl border border-gray-200 dark:border-slate-700/80 shadow-sm p-6">
          <div className="flex items-center gap-3 pb-4 mb-5 border-b border-gray-100 dark:border-slate-700/70">
            <div className="w-9 h-9 rounded-xl bg-blue-100 dark:bg-blue-500/20 flex items-center justify-center flex-shrink-0">
              <KeyRound className="h-4 w-4 text-blue-700 dark:text-sky-300" />
            </div>
            <div>
              <h2 className="text-base font-bold text-gray-900">
                Konfigurasi Webhook SeaTalk
              </h2>
              <p className="text-xs text-gray-500">
                Pisahkan grup tujuan antara laporan Closing LM dan Monitor STD
              </p>
            </div>
          </div>

          {isLoading ? (
            <div className="py-10 text-center text-sm text-gray-400">
              Memuat pengaturan...
            </div>
          ) : (
            <form onSubmit={handleSave} className="space-y-5">
              {/* Field 1: Webhook Closing LM */}
              <div className="space-y-2 rounded-xl border border-gray-200 dark:border-slate-700/70 bg-gray-50/70 dark:bg-slate-900/50 p-4">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label
                    htmlFor="seatalk-webhook-url"
                    className="block text-xs font-bold text-gray-700 dark:text-slate-200 uppercase tracking-wider"
                  >
                    Webhook SeaTalk — Closing LM
                  </label>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="dark:border-slate-600 dark:hover:bg-slate-700"
                    loading={testingTarget === "closing"}
                    disabled={isSaving || !!testingTarget || !webhookUrl.trim()}
                    onClick={() => handleTestWebhook("closing")}
                  >
                    <Send className="h-3.5 w-3.5" />
                    Test Closing
                  </Button>
                </div>
                <div className="relative">
                  <KeyRound className="h-4 w-4 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="seatalk-webhook-url"
                    type="url"
                    value={webhookUrl}
                    onChange={(e) => setWebhookUrl(e.target.value)}
                    placeholder="https://openapi.seatalk.io/webhook/group/xxxxxxxx"
                    className="w-full pl-9 pr-3 py-2.5 text-sm border border-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500 font-mono"
                  />
                </div>
                <p className="text-xs text-gray-500">
                  Digunakan untuk tombol <strong>Confirm &amp; Send Seatalk</strong>, Auto Confirm Soko (setelah autofill C1, C2 &amp; Closing selesai), Reminder <strong>23:20 WIB</strong>, dan Daily Summary <strong>00:05 WIB</strong>.
                </p>
                {updatedAt && (
                  <p className="text-[11px] text-gray-400">
                    Terakhir diperbarui: {updatedAt} {updatedBy ? `oleh ${updatedBy}` : ""}
                  </p>
                )}
              </div>

              {/* Field 2: Webhook Monitor STD */}
              <div className="space-y-2 rounded-xl border border-sky-200 dark:border-sky-500/30 bg-sky-50/70 dark:bg-sky-950/30 p-4">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label
                    htmlFor="seatalk-std-webhook-url"
                    className="block text-xs font-bold text-sky-800 dark:text-sky-300 uppercase tracking-wider"
                  >
                    Webhook SeaTalk — Monitor STD (09:00 WIB)
                  </label>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="dark:border-slate-600 dark:hover:bg-slate-700"
                    loading={testingTarget === "std"}
                    disabled={isSaving || !!testingTarget || !stdWebhookUrl.trim()}
                    onClick={() => handleTestWebhook("std")}
                  >
                    <Send className="h-3.5 w-3.5" />
                    Test STD
                  </Button>
                </div>
                <div className="relative">
                  <KeyRound className="h-4 w-4 text-sky-500 dark:text-sky-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    id="seatalk-std-webhook-url"
                    type="url"
                    value={stdWebhookUrl}
                    onChange={(e) => setStdWebhookUrl(e.target.value)}
                    placeholder="https://openapi.seatalk.io/webhook/group/yyyyyyyy"
                    className="w-full pl-9 pr-3 py-2.5 text-sm border border-sky-200 dark:border-slate-700 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-500 font-mono"
                  />
                </div>
                <p className="text-xs text-gray-600 dark:text-slate-300">
                  Webhook khusus grup tujuan untuk pengiriman otomatis gambar &amp; summary <strong>Monitor STD</strong> setiap jam <strong>09:00 WIB</strong>.
                </p>
                {stdUpdatedAt && (
                  <p className="text-[11px] text-gray-500 dark:text-slate-400">
                    Terakhir diperbarui: {stdUpdatedAt} {stdUpdatedBy ? `oleh ${stdUpdatedBy}` : ""}
                  </p>
                )}
              </div>

              {statusBanner && (
                <div
                  className={`flex items-start gap-2 text-sm p-3 rounded-lg ${
                    statusBanner.type === "success"
                      ? "bg-green-50 text-green-700 dark:text-emerald-300 border border-green-200 dark:border-emerald-500/35"
                      : "bg-red-50 text-red-700 dark:text-rose-300 border border-red-200 dark:border-rose-500/35"
                  }`}
                >
                  {statusBanner.type === "success" ? (
                    <CheckCircle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                  ) : (
                    <AlertTriangle className="h-4 w-4 flex-shrink-0 mt-0.5" />
                  )}
                  <span>{statusBanner.msg}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-3 pt-2 border-t border-gray-100 dark:border-slate-700/70">
                <Button type="submit" loading={isSaving} disabled={!!testingTarget} className="w-full sm:w-auto">
                  <Save className="h-4 w-4" />
                  Simpan Semua Webhook
                </Button>
              </div>
            </form>
          )}
        </div>

        {/* Kolom Kanan (7/12): Jadwal Otomatis SeaTalk 23:20, 00:05 & 09:00 WIB */}
        <div className="xl:col-span-7 bg-white rounded-2xl border border-gray-200 dark:border-slate-700/80 shadow-sm p-6 space-y-5">
          <div className="flex items-start justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 bg-amber-100 rounded-xl flex items-center justify-center flex-shrink-0">
                <Clock className="h-5 w-5 text-amber-700 dark:text-amber-300" />
              </div>
              <div>
                <h2 className="text-base font-bold text-gray-900">
                  Jadwal Laporan &amp; Reminder Otomatis SeaTalk
                </h2>
                <p className="text-xs text-gray-500 mt-0.5">
                  Otomatis berjalan sesuai jadwal WIB (cron eksternal / Google Apps Script) dengan guard jendela waktu &amp; anti-duplikat harian.
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {/* Card Auto Confirm Soko Hub (08:05 C1, 12:30 C2, 23:19 C3 WIB) */}
            <div className="rounded-xl border border-emerald-200 dark:border-emerald-500/35 bg-emerald-50/80 dark:bg-emerald-950/35 p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-bold text-emerald-900 dark:text-emerald-200">
                    <Building2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                    Auto Confirm Soko
                  </span>
                  <Badge variant="green" className="whitespace-nowrap flex-shrink-0">
                    {sokoCutoff === "C1"
                      ? "Setelah Autofill C1"
                      : sokoCutoff === "C2"
                      ? "Setelah Autofill C2"
                      : "Setelah Autofill / 23:19"}
                  </Badge>
                </div>
                <p className="text-xs text-gray-600 dark:text-slate-300 leading-relaxed">
                  Auto Confirm Soko Hub ke SeaTalk dijalankan otomatis tepat setelah autofill Soko selesai pada Cutoff 1 (08:00–10:00), Cutoff 2 (12:00–15:00), dan Closing (22:50–23:58 / cadangan 23:19 WIB).
                </p>
                <div className="inline-flex rounded-lg border border-emerald-200 dark:border-emerald-500/40 bg-white/80 dark:bg-slate-900/60 p-0.5 gap-0.5">
                  {(
                    [
                      { id: "C1", label: "Cutoff 1 · 08:00–10:00" },
                      { id: "C2", label: "Cutoff 2 · 12:00–15:00" },
                      { id: "C3", label: "Closing · ≥22:50" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setSokoCutoff(opt.id)}
                      className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                        sokoCutoff === opt.id
                          ? "bg-emerald-600 text-white shadow-2xs"
                          : "text-gray-600 dark:text-slate-300 hover:bg-emerald-100/70 dark:hover:bg-emerald-900/40"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="dark:border-slate-600 dark:hover:bg-slate-700"
                  loading={runningCron === "auto-confirm-soko-preview"}
                  disabled={!!runningCron}
                  onClick={() => handleRunCronJob("auto-confirm-soko", true)}
                >
                  <Eye className="h-3.5 w-3.5" />
                  Preview
                </Button>
                <Button
                  type="button"
                  size="sm"
                  loading={runningCron === "auto-confirm-soko-send"}
                  disabled={!!runningCron || !webhookUrl.trim()}
                  onClick={() => handleRunCronJob("auto-confirm-soko", false)}
                >
                  <Send className="h-3.5 w-3.5" />
                  Kirim Sekarang
                </Button>
              </div>
            </div>

            {/* Card Summary Cutoff 1 & 2 (10:05 & 15:05 WIB) */}
            <div className="rounded-xl border border-violet-200 dark:border-violet-500/35 bg-violet-50/80 dark:bg-violet-950/35 p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-bold text-violet-900 dark:text-violet-200">
                    <FileBarChart2 className="h-4 w-4 text-violet-600 dark:text-violet-400 flex-shrink-0" />
                    Summary Cutoff
                  </span>
                  <Badge variant="blue" className="whitespace-nowrap flex-shrink-0">
                    10:05 &amp; 15:05 WIB
                  </Badge>
                </div>
                <p className="text-xs text-gray-600 dark:text-slate-300 leading-relaxed">
                  Setelah Cutoff 1 (10:00) dan Cutoff 2 (15:00) berakhir, kirim gambar + rekap seluruh Hub (total agregat &amp; daftar Hub belum submit). Slot mengikuti pilihan Auto Confirm Soko (Cutoff 2 untuk 15:05, selain itu Cutoff 1).
                </p>
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="dark:border-slate-600 dark:hover:bg-slate-700"
                  loading={runningCron === "cutoff-summary-preview"}
                  disabled={!!runningCron}
                  onClick={() => handleRunCronJob("cutoff-summary", true)}
                >
                  <Eye className="h-3.5 w-3.5" />
                  Preview
                </Button>
                <Button
                  type="button"
                  size="sm"
                  loading={runningCron === "cutoff-summary-send"}
                  disabled={!!runningCron || !webhookUrl.trim()}
                  onClick={() => handleRunCronJob("cutoff-summary", false)}
                >
                  <Send className="h-3.5 w-3.5" />
                  Kirim Sekarang
                </Button>
              </div>
            </div>

            {/* Card 23:20 WIB Reminder */}
            <div className="rounded-xl border border-amber-200 dark:border-amber-500/35 bg-amber-50/80 dark:bg-amber-950/35 p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-bold text-amber-900 dark:text-amber-200">
                    <BellRing className="h-4 w-4 text-amber-600 dark:text-amber-400 flex-shrink-0" />
                    Reminder Closing
                  </span>
                  <Badge variant="yellow" className="whitespace-nowrap flex-shrink-0">23:20 WIB</Badge>
                </div>
                <p className="text-xs text-gray-600 dark:text-slate-300 leading-relaxed">
                  Men-tag PIC Hub yang belum submit Closing hari ini agar segera submit sebelum batas 23:59 WIB.
                </p>
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="dark:border-slate-600 dark:hover:bg-slate-700"
                  loading={runningCron === "reminder-closing-preview"}
                  disabled={!!runningCron}
                  onClick={() => handleRunCronJob("reminder-closing", true)}
                >
                  <Eye className="h-3.5 w-3.5" />
                  Preview
                </Button>
                <Button
                  type="button"
                  size="sm"
                  loading={runningCron === "reminder-closing-send"}
                  disabled={!!runningCron || !webhookUrl.trim()}
                  onClick={() => handleRunCronJob("reminder-closing", false)}
                >
                  <Send className="h-3.5 w-3.5" />
                  Kirim Sekarang
                </Button>
              </div>
            </div>

            {/* Card 00:05 WIB Summary */}
            <div className="rounded-xl border border-blue-200 dark:border-blue-500/35 bg-blue-50/80 dark:bg-blue-950/35 p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-bold text-blue-900 dark:text-blue-200">
                    <FileBarChart2 className="h-4 w-4 text-blue-600 dark:text-blue-400 flex-shrink-0" />
                    Daily Summary
                  </span>
                  <Badge variant="blue" className="whitespace-nowrap flex-shrink-0">00:05 WIB</Badge>
                </div>
                <p className="text-xs text-gray-600 dark:text-slate-300 leading-relaxed">
                  Mengirim gambar report + caption seluruh Hub kemarin (belum isi report, Productivity kosong, gantungan Delivering &amp; On-Hold).
                </p>
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="dark:border-slate-600 dark:hover:bg-slate-700"
                  loading={runningCron === "daily-summary-preview"}
                  disabled={!!runningCron}
                  onClick={() => handleRunCronJob("daily-summary", true)}
                >
                  <Eye className="h-3.5 w-3.5" />
                  Preview
                </Button>
                <Button
                  type="button"
                  size="sm"
                  loading={runningCron === "daily-summary-send"}
                  disabled={!!runningCron || !webhookUrl.trim()}
                  onClick={() => handleRunCronJob("daily-summary", false)}
                >
                  <Send className="h-3.5 w-3.5" />
                  Kirim Sekarang
                </Button>
              </div>
            </div>

            {/* Card 09:00 WIB Monitor STD Report */}
            <div className="rounded-xl border border-sky-200 dark:border-sky-500/35 bg-sky-50/80 dark:bg-sky-950/35 p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-bold text-sky-900 dark:text-sky-200">
                    <TrendingUp className="h-4 w-4 text-sky-600 dark:text-sky-400 flex-shrink-0" />
                    Monitor STD
                  </span>
                  <Badge variant="blue" className="whitespace-nowrap flex-shrink-0">09:00 WIB</Badge>
                </div>
                <p className="text-xs text-gray-600 dark:text-slate-300 leading-relaxed">
                  Mengirim gambar dashboard Monitor STD (KPI + grafik 14 hari + ranking Hub) beserta daftar Hub di bawah target ke Webhook STD.
                </p>
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="dark:border-slate-600 dark:hover:bg-slate-700"
                  loading={runningCron === "std-report-preview"}
                  disabled={!!runningCron}
                  onClick={() => handleRunCronJob("std-report", true)}
                >
                  <Eye className="h-3.5 w-3.5" />
                  Preview
                </Button>
                <Button
                  type="button"
                  size="sm"
                  loading={runningCron === "std-report-send"}
                  disabled={!!runningCron || !stdWebhookUrl.trim()}
                  onClick={() => handleRunCronJob("std-report", false)}
                >
                  <Send className="h-3.5 w-3.5" />
                  Kirim Sekarang
                </Button>
              </div>
            </div>

            {/* Card Auto Arsip Baris Lama (> 2 Bulan) */}
            <div className="rounded-xl border border-teal-200 dark:border-teal-500/35 bg-teal-50/80 dark:bg-teal-950/35 p-4 flex flex-col justify-between gap-3">
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 text-sm font-bold text-teal-900 dark:text-teal-200">
                    <Archive className="h-4 w-4 text-teal-600 dark:text-teal-400 flex-shrink-0" />
                    Auto Arsip (&gt; 2 Bulan)
                  </span>
                  <Badge variant="green" className="whitespace-nowrap flex-shrink-0">
                    Aktif Otomatis
                  </Badge>
                </div>
                <p className="text-xs text-gray-600 dark:text-slate-300 leading-relaxed">
                  Memindahkan baris lama (&gt; 2 bulan) dari DATA_CLOSING, DATA_CUTOFF, CUTI_LOG, dan seluruh RAW_&lt;HUB&gt; ke sheet tersembunyi ARCHIVE_* otomatis setiap hari setelah Daily Summary 00:05 WIB.
                </p>
                {lastArchiveSummary?.updatedAt && (
                  <p className="text-[11px] text-teal-700 dark:text-teal-300 font-medium">
                    Terakhir jalan: {lastArchiveSummary.updatedAt} ({lastArchiveSummary.totalArchived ?? 0} baris diarsipkan)
                  </p>
                )}
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="dark:border-slate-600 dark:hover:bg-slate-700"
                  loading={runningCron === "archive-preview"}
                  disabled={!!runningCron}
                  onClick={() => handleRunCronJob("archive", true)}
                >
                  <Eye className="h-3.5 w-3.5" />
                  Preview
                </Button>
                <Button
                  type="button"
                  size="sm"
                  loading={runningCron === "archive-send"}
                  disabled={!!runningCron}
                  onClick={() => handleRunCronJob("archive", false)}
                >
                  <Archive className="h-3.5 w-3.5" />
                  Arsipkan Sekarang
                </Button>
              </div>
            </div>
          </div>

          {cronPreview && (
            <div className="rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/90 text-slate-800 dark:text-slate-100 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-amber-700 dark:text-amber-300">
                  {cronPreview.title}
                </span>
                <button
                  type="button"
                  onClick={() => setCronPreview(null)}
                  className="text-[11px] font-semibold text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white cursor-pointer"
                >
                  Tutup
                </button>
              </div>
              {cronPreview.imageDataUrl && (
                <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950/60 p-2 overflow-x-auto">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={cronPreview.imageDataUrl}
                    alt="Preview Gambar Report SeaTalk"
                    className="w-full max-w-3xl rounded border border-slate-200 dark:border-slate-700 mx-auto"
                  />
                </div>
              )}
              <pre className="text-xs whitespace-pre-wrap font-sans leading-relaxed max-h-80 overflow-y-auto text-slate-700 dark:text-slate-200">
                {cronPreview.text}
              </pre>
            </div>
          )}

          <div className="pt-3 border-t border-gray-100 dark:border-slate-700/70 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <p className="text-xs font-semibold text-gray-700 dark:text-slate-200">
                Opsional — Script Trigger Google Apps Script (10:05, 15:05, 23:19, 23:20, 00:05 &amp; 09:00 WIB)
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="dark:border-slate-600 dark:hover:bg-slate-700"
                onClick={() => {
                  navigator.clipboard.writeText(gasScheduleSnippet);
                  toast.success("Script Google Apps Script disalin!");
                }}
              >
                <Copy className="h-3.5 w-3.5" />
                Copy Script GAS
              </Button>
            </div>
            <pre className="rounded-lg border border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-900/75 p-3 text-[11px] font-mono text-gray-700 dark:text-slate-200 overflow-x-auto max-h-56">
              {gasScheduleSnippet}
            </pre>
          </div>
        </div>
      </div>
    </div>
  );
}
