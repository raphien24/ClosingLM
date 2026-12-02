import { NextRequest, NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { batchGetSheetData } from "@/lib/sheets";
import { getAllHubs } from "@/lib/userMapping";
import {
  computeTotalVolume,
  DATA_CUTOFF_SHEET,
  rowToClosingData,
  rowToCutoffClosingData,
  toCutoffSnapshot,
} from "@/lib/utils";
import { parseCutoffSlot } from "@/lib/cutoffUtils";
import { ClosingData, CutoffSlot, CutoffSnapshotSummary, KpiSummary } from "@/types/closing";
import { todayWIB, normalizeToYMD, parseTimestamp } from "@/lib/dateUtils";
import { getDailyProductivityByHubs, HubDailyProductivity } from "@/lib/productivityService";

const SHEET = "DATA_CLOSING";

function keepLatestByHub(rows: ClosingData[]): Map<string, ClosingData> {
  const map = new Map<string, ClosingData>();
  for (const d of rows) {
    const key = d.nama_hub.toLowerCase().trim();
    if (!key) continue;
    const prev = map.get(key);
    if (
      !prev ||
      (parseTimestamp(d.submitted_at)?.getTime() ?? 0) >=
        (parseTimestamp(prev.submitted_at)?.getTime() ?? 0)
    ) {
      map.set(key, d);
    }
  }
  return map;
}

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { searchParams } = new URL(req.url);
  const today = todayWIB();
  const dateParam = normalizeToYMD(searchParams.get("date") || today);
  const hubFilter = searchParams.get("hub");
  const cutoff = parseCutoffSlot(searchParams.get("cutoff"), "C3");

  try {
    const [batch, allHubsList] = await Promise.all([
      batchGetSheetData([SHEET, DATA_CUTOFF_SHEET]),
      getAllHubs(),
    ]);

    const closingSheetRows = batch.get(SHEET) || [];
    const cutoffSheetRows = batch.get(DATA_CUTOFF_SHEET) || [];

    const hubFilterSet = hubFilter
      ? new Set(hubFilter.split(",").map((h) => h.trim().toLowerCase()).filter(Boolean))
      : null;

    const filterHubMatch = (hubName: string) =>
      !hubFilterSet || hubFilterSet.has(hubName.toLowerCase().trim());

    const c3Parsed = closingSheetRows
      .slice(1)
      .filter((r) => r && r.length > 1 && normalizeToYMD(r[0]) === dateParam)
      .map(rowToClosingData)
      .filter((d) => filterHubMatch(d.nama_hub));

    const cutoffParsed = cutoffSheetRows
      .slice(1)
      .filter((r) => r && r.length > 2 && normalizeToYMD(r[0]) === dateParam)
      .map(rowToCutoffClosingData)
      .filter((d) => filterHubMatch(d.nama_hub));

    const mapC1 = keepLatestByHub(cutoffParsed.filter((d) => d.cutoff_slot === "C1"));
    const mapC2 = keepLatestByHub(cutoffParsed.filter((d) => d.cutoff_slot === "C2"));
    const mapC3 = keepLatestByHub(c3Parsed);

    const activeMap = cutoff === "C1" ? mapC1 : cutoff === "C2" ? mapC2 : mapC3;
    const closingData: ClosingData[] = Array.from(activeMap.values());
    const submittedHubs = new Set(closingData.map((d) => d.nama_hub.toLowerCase().trim()));

    const filteredHubs = hubFilterSet
      ? allHubsList.filter((h) => hubFilterSet.has(h.toLowerCase()))
      : allHubsList;

    const emptyRow = (hub: string): ClosingData => ({
      tanggal: dateParam, nama_hub: hub, cutoff_slot: cutoff,
      in_hub_transported: null, in_hub_received: null,
      in_hub_assigning: null, in_hub_assigned: null,
      fleet_delivering: null, fleet_delivered: null,
      fleet_oh_volume: null, fleet_oh_total: null,
      dedicated_actual_2wh: null, kurir_plus_actual_2wh: null,
      dedicated_actual_4wh: null, mitra_actual_2wh: null, mitra_actual_4wh: null,
      backlog_total: null,
      total_expedite: null,
      parcel_sweeper_total: null, parcel_sweeper_scanned_pct: null,
      submitted_at: "", submitted_by: "",
    });

    const missing = filteredHubs
      .filter((h) => !submittedHubs.has(h.toLowerCase().trim()))
      .map(emptyRow);

    const rawAllData = [...closingData, ...missing];

    // Ambil Daily Productivity per Hub hanya saat melihat Cutoff 3 (Closing)
    let prodByHub = new Map<string, HubDailyProductivity>();
    if (cutoff === "C3") {
      try {
        prodByHub = await getDailyProductivityByHubs(filteredHubs, dateParam);
      } catch (e) {
        console.error("Failed fetching daily productivity for dashboard:", e);
      }
    }

    const allData: ClosingData[] = rawAllData.map((row) => {
      const hubKey = row.nama_hub.toLowerCase().trim();
      const prod = cutoff === "C3" ? prodByHub.get(hubKey) : undefined;
      const totalVolume = computeTotalVolume(row);

      const backlogPct =
        totalVolume &&
        totalVolume > 0 &&
        row.backlog_total !== null &&
        row.backlog_total !== undefined
          ? Math.round((row.backlog_total / totalVolume) * 1000) / 10
          : null;

      const snapshots: Partial<Record<CutoffSlot, CutoffSnapshotSummary>> = {};
      const s1 = mapC1.get(hubKey);
      const s2 = mapC2.get(hubKey);
      const s3 = mapC3.get(hubKey);
      if (s1) snapshots.C1 = toCutoffSnapshot(s1, "C1");
      if (s2) snapshots.C2 = toCutoffSnapshot(s2, "C2");
      if (s3) snapshots.C3 = toCutoffSnapshot(s3, "C3");

      return {
        ...row,
        cutoff_slot: cutoff,
        cutoff_snapshots: snapshots,
        total_volume: totalVolume,
        backlog_pct: backlogPct,
        prod_2w_dedicated: prod?.prod_2w_dedicated ?? null,
        prod_2w_kurir_plus: prod?.prod_2w_kurir_plus ?? null,
        prod_4w_dedicated: prod?.prod_4w_dedicated ?? null,
        prod_2w_mitra: prod?.prod_2w_mitra ?? null,
        prod_4w_mitra: prod?.prod_4w_mitra ?? null,
        target_2w_dedicated: prod?.target_2w_dedicated ?? null,
        target_2w_kurir_plus: prod?.target_2w_kurir_plus ?? null,
        target_4w_dedicated: prod?.target_4w_dedicated ?? null,
        target_2w_mitra: prod?.target_2w_mitra ?? null,
        target_4w_mitra: prod?.target_4w_mitra ?? null,
      };
    });

    // KPI
    const totalDelivered = closingData.reduce((s, d) => s + (d.fleet_delivered || 0), 0);
    const totalOnhold    = closingData.reduce((s, d) => s + (d.fleet_oh_total  || 0), 0);
    const totalBacklog   = closingData.reduce((s, d) => s + (d.backlog_total   || 0), 0);

    const kpi: KpiSummary = {
      totalDelivered,
      totalOnhold,
      totalBacklog,
      hubUpdated: submittedHubs.size,
      hubTotal: filteredHubs.length,
    };

    const countForMap = (m: Map<string, ClosingData>) =>
      filteredHubs.filter((h) => Boolean(m.get(h.toLowerCase().trim())?.submitted_at)).length;

    return NextResponse.json({
      success: true,
      date: dateParam,
      cutoff,
      cutoffCounts: {
        C1: countForMap(mapC1),
        C2: countForMap(mapC2),
        C3: countForMap(mapC3),
        totalHubs: filteredHubs.length,
      },
      closingData: allData,
      kpi,
      allHubs: allHubsList,
    });
  } catch (err) {
    console.error("Dashboard error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Error" },
      { status: 500 }
    );
  }
}
