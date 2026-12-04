import type { ClosingData, CutoffSlot } from "@/types/closing";

export type { CutoffSlot };

export const CUTOFF_SLOTS: readonly CutoffSlot[] = ["C1", "C2", "C3"] as const;

export function parseCutoffSlot(
  raw: string | null | undefined,
  fallback: CutoffSlot = "C3"
): CutoffSlot {
  const norm = String(raw ?? "").trim().toUpperCase();
  if (norm === "C1" || norm === "CUTOFF1" || norm === "1") return "C1";
  if (norm === "C2" || norm === "CUTOFF2" || norm === "2") return "C2";
  if (norm === "C3" || norm === "CUTOFF3" || norm === "3" || norm === "CLOSING") return "C3";
  return fallback;
}

export const CUTOFF_10_KEYS: (keyof ClosingData)[] = [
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
];

export const CLOSING_17_KEYS: (keyof ClosingData)[] = [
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

export function getRequiredKeysForCutoff(cutoff: CutoffSlot): (keyof ClosingData)[] {
  return cutoff === "C3" ? CLOSING_17_KEYS : CUTOFF_10_KEYS;
}

export interface CutoffConfigItem {
  id: CutoffSlot;
  label: string;
  shortLabel: string;
  badgeLabel: string;
  windowLabel: string;
  startSec: number;
  endSec: number;
  strictLock: boolean;
}

export const CUTOFF_CONFIG: Record<CutoffSlot, CutoffConfigItem> = {
  C1: {
    id: "C1",
    label: "Cutoff 1",
    shortLabel: "Cutoff 1",
    badgeLabel: "08:00–10:00 WIB",
    windowLabel: "08:00 – 10:00 WIB",
    startSec: 8 * 3600,
    endSec: 10 * 3600,
    strictLock: true,
  },
  C2: {
    id: "C2",
    label: "Cutoff 2",
    shortLabel: "Cutoff 2",
    badgeLabel: "12:00–15:00 WIB",
    windowLabel: "12:00 – 15:00 WIB",
    startSec: 12 * 3600,
    endSec: 15 * 3600,
    strictLock: true,
  },
  C3: {
    id: "C3",
    label: "Cutoff 3 (Closing)",
    shortLabel: "Closing (C3)",
    badgeLabel: "18:00–00:00 WIB",
    windowLabel: "18:00 – 00:00 WIB (Bebas Sesuai Tanggal)",
    startSec: 18 * 3600,
    endSec: 86399,
    strictLock: false,
  },
};

export function getWibClockInfo(now: Date = new Date()): {
  todayYmd: string;
  elapsedSec: number;
  hhmm: string;
} {
  const wibEpochMs = now.getTime() + 7 * 3600 * 1000;
  const msInDay = 86400 * 1000;
  const elapsedSec = Math.floor((((wibEpochMs % msInDay) + msInDay) % msInDay) / 1000);
  const todayYmd = new Date(wibEpochMs).toISOString().slice(0, 10);
  const hh = String(Math.floor(elapsedSec / 3600)).padStart(2, "0");
  const mm = String(Math.floor((elapsedSec % 3600) / 60)).padStart(2, "0");
  return { todayYmd, elapsedSec, hhmm: `${hh}:${mm}` };
}

export function formatDurationHms(totalSec: number): {
  hh: string;
  mm: string;
  ss: string;
  text: string;
} {
  const clamped = Math.max(0, Math.floor(totalSec));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  const hh = String(h).padStart(2, "0");
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return { hh, mm, ss, text: `${hh}:${mm}:${ss}` };
}

export interface CutoffWindowStatus {
  isOpen: boolean;
  isLiveWindow: boolean;
  reason: string | null;
  opensInSec: number | null;
  remainingSec: number | null;
  todayYmd: string;
  hhmm: string;
}

export function getCutoffWindowStatus(
  cutoff: CutoffSlot,
  targetDate: string,
  now: Date = new Date()
): CutoffWindowStatus {
  const { todayYmd, elapsedSec, hhmm } = getWibClockInfo(now);
  const cfg = CUTOFF_CONFIG[cutoff];

  if (cutoff === "C3") {
    const isFuture = Boolean(targetDate && targetDate > todayYmd);
    const isLiveWindow = targetDate === todayYmd && elapsedSec >= cfg.startSec;
    return {
      isOpen: Boolean(targetDate && !isFuture),
      isLiveWindow,
      reason: isFuture ? "Tanggal melebihi hari ini." : null,
      opensInSec: null,
      remainingSec: isLiveWindow ? Math.max(0, 86399 - elapsedSec) : null,
      todayYmd,
      hhmm,
    };
  }

  if (targetDate !== todayYmd) {
    return {
      isOpen: false,
      isLiveWindow: false,
      reason: `${cfg.label} hanya dapat diisi untuk tanggal hari ini (${todayYmd}) pada pukul ${cfg.windowLabel}.`,
      opensInSec: null,
      remainingSec: null,
      todayYmd,
      hhmm,
    };
  }

  if (elapsedSec < cfg.startSec) {
    return {
      isOpen: false,
      isLiveWindow: false,
      reason: `Pengisian ${cfg.label} belum dibuka. Jadwal buka pukul ${cfg.windowLabel} (sekarang ${hhmm} WIB).`,
      opensInSec: cfg.startSec - elapsedSec,
      remainingSec: null,
      todayYmd,
      hhmm,
    };
  }

  if (elapsedSec > cfg.endSec) {
    return {
      isOpen: false,
      isLiveWindow: false,
      reason: `Waktu pengisian ${cfg.label} (${cfg.windowLabel}) hari ini sudah berakhir (sekarang ${hhmm} WIB).`,
      opensInSec: null,
      remainingSec: 0,
      todayYmd,
      hhmm,
    };
  }

  return {
    isOpen: true,
    isLiveWindow: true,
    reason: null,
    opensInSec: null,
    remainingSec: cfg.endSec - elapsedSec,
    todayYmd,
    hhmm,
  };
}

export function getDefaultInputCutoff(
  targetDate: string,
  now: Date = new Date()
): CutoffSlot {
  const { todayYmd, elapsedSec } = getWibClockInfo(now);
  if (targetDate !== todayYmd) return "C3";
  if (elapsedSec >= 8 * 3600 && elapsedSec <= 10 * 3600) return "C1";
  if (elapsedSec >= 12 * 3600 && elapsedSec <= 15 * 3600) return "C2";
  return "C3";
}

export function getDefaultDashboardCutoff(
  targetDate: string,
  now: Date = new Date()
): CutoffSlot {
  const { todayYmd, elapsedSec } = getWibClockInfo(now);
  if (targetDate !== todayYmd) return "C3";
  if (elapsedSec >= 8 * 3600 && elapsedSec < 12 * 3600) return "C1";
  if (elapsedSec >= 12 * 3600 && elapsedSec < 18 * 3600) return "C2";
  return "C3";
}

export interface NavbarCountdownPhase {
  label: string;
  badgeText: string;
  subLabel: string;
  remainingSec: number;
  remainingPct: number;
  urgency: "normal" | "warning" | "critical";
}

export function getNavbarCountdownPhase(now: Date = new Date()): NavbarCountdownPhase {
  const { elapsedSec } = getWibClockInfo(now);

  if (elapsedSec < 8 * 3600) {
    const remainingSec = 8 * 3600 - elapsedSec;
    return {
      label: "Menuju Cutoff 1",
      badgeText: "08:00 WIB",
      subLabel: "C1 · WIB",
      remainingSec,
      remainingPct: Math.min(100, Math.max(0, (remainingSec / (8 * 3600)) * 100)),
      urgency: "normal",
    };
  }

  if (elapsedSec <= 10 * 3600) {
    const remainingSec = 10 * 3600 - elapsedSec;
    const urgency =
      remainingSec < 900 ? "critical" : remainingSec < 2700 ? "warning" : "normal";
    return {
      label: "Batas Cutoff 1",
      badgeText:
        urgency === "critical" ? "Kritis" : urgency === "warning" ? "Segera" : "s/d 10:00",
      subLabel: "Cutoff 1 · WIB",
      remainingSec,
      remainingPct: Math.min(100, Math.max(0, (remainingSec / 7200) * 100)),
      urgency,
    };
  }

  if (elapsedSec < 12 * 3600) {
    const remainingSec = 12 * 3600 - elapsedSec;
    return {
      label: "Menuju Cutoff 2",
      badgeText: "12:00 WIB",
      subLabel: "C2 · WIB",
      remainingSec,
      remainingPct: Math.min(100, Math.max(0, (remainingSec / 7200) * 100)),
      urgency: "normal",
    };
  }

  if (elapsedSec <= 15 * 3600) {
    const remainingSec = 15 * 3600 - elapsedSec;
    const urgency =
      remainingSec < 900 ? "critical" : remainingSec < 2700 ? "warning" : "normal";
    return {
      label: "Batas Cutoff 2",
      badgeText:
        urgency === "critical" ? "Kritis" : urgency === "warning" ? "Segera" : "s/d 15:00",
      subLabel: "Cutoff 2 · WIB",
      remainingSec,
      remainingPct: Math.min(100, Math.max(0, (remainingSec / (3 * 3600)) * 100)),
      urgency,
    };
  }

  if (elapsedSec < 18 * 3600) {
    const remainingSec = 18 * 3600 - elapsedSec;
    return {
      label: "Menuju Closing",
      badgeText: "18:00 WIB",
      subLabel: "C3 · WIB",
      remainingSec,
      remainingPct: Math.min(100, Math.max(0, (remainingSec / (3 * 3600)) * 100)),
      urgency: "normal",
    };
  }

  const remainingSec = Math.max(0, 86399 - elapsedSec);
  const urgency =
    remainingSec < 3600 ? "critical" : remainingSec < 7200 ? "warning" : "normal";
  return {
    label: "Batas Closing",
    badgeText:
      urgency === "critical" ? "Kritis" : urgency === "warning" ? "Segera" : "EOD 23:59",
    subLabel: "Closing · WIB",
    remainingSec,
    remainingPct: Math.min(100, Math.max(0, (remainingSec / (6 * 3600)) * 100)),
    urgency,
  };
}
