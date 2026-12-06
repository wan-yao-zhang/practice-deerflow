import { ANCHOR_TYPES, CONTENT_CARRIER_LABELS, type AnchorType } from "../lib/backlink-types";

export interface AnchorDistItem {
  type: AnchorType;
  label: string;
  count: number;
  pct: number;
  targetMin?: number;
  targetMax?: number;
  status: "ok" | "low" | "high" | "neutral";
}

export interface ProjectHealthStats {
  totalActive: number;
  liveCount: number;
  pendingCount: number;
  indexedCount: number;
  dofollowCount: number;
  trafficChannelCount: number;
  anchorDist: AnchorDistItem[];
  carrierDist: Array<{ carrier: string; label: string; count: number }>;
  targetPageDist: Array<{ url: string; count: number }>;
  weeklyTrend: Array<{ week: string; count: number }>;
  gsc28d: {
    clicks: number;
    impressions: number;
    position: number | null;
  } | null;
}

export async function getProjectHealthStats(
  db: D1Database,
  projectId: number,
  metricsSiteId?: string | null,
): Promise<ProjectHealthStats> {
  const subs = await db
    .prepare(
      `SELECT s.status, s.target_url, s.anchor_type, s.measured_rel, s.google_indexed,
              r.content_carrier, r.brings_traffic,
              COALESCE(s.submitted_at, s.created_at) AS dt
       FROM bl_submissions s
       JOIN bl_resources r ON r.id = s.resource_id
       WHERE s.project_id = ? AND s.status IN ('live', 'pending_review', 'todo_retry')`,
    )
    .bind(projectId)
    .all<{
      status: string;
      target_url: string | null;
      anchor_type: string;
      measured_rel: string | null;
      google_indexed: number;
      content_carrier: string | null;
      brings_traffic: number | null;
      dt: string;
    }>();

  const rows = subs.results || [];
  let liveCount = 0;
  let pendingCount = 0;
  let indexedCount = 0;
  let dofollowCount = 0;
  let trafficChannelCount = 0;
  const anchorCounts = new Map<string, number>();
  const carrierCounts = new Map<string, number>();
  const targetCounts = new Map<string, number>();
  const weekCounts = new Map<string, number>();

  for (const r of rows) {
    if (r.status === "live") liveCount++;
    if (r.status === "pending_review") pendingCount++;
    if (r.google_indexed) indexedCount++;
    if (r.measured_rel === "dofollow" || r.measured_rel === "mixed") dofollowCount++;
    if (r.brings_traffic) trafficChannelCount++;

    anchorCounts.set(r.anchor_type, (anchorCounts.get(r.anchor_type) || 0) + 1);
    const carrierKey = r.content_carrier || "general";
    carrierCounts.set(carrierKey, (carrierCounts.get(carrierKey) || 0) + 1);
    const tUrl = (r.target_url || "未填目标页").trim();
    targetCounts.set(tUrl, (targetCounts.get(tUrl) || 0) + 1);

    const day = (r.dt || "").slice(0, 10);
    if (day) {
      const weekKey = day.slice(0, 7); // YYYY-MM or week bucket
      weekCounts.set(weekKey, (weekCounts.get(weekKey) || 0) + 1);
    }
  }

  const totalActive = rows.length;
  const anchorDist: AnchorDistItem[] = ANCHOR_TYPES.map((a) => {
    const count = anchorCounts.get(a.value) || 0;
    const pctVal = totalActive > 0 ? Math.round((count / totalActive) * 100) : 0;
    let status: AnchorDistItem["status"] = "neutral";
    if (totalActive >= 5 && a.targetMin != null && a.targetMax != null) {
      if (pctVal < a.targetMin) status = "low";
      else if (pctVal > a.targetMax) status = "high";
      else status = "ok";
    }
    return {
      type: a.value,
      label: a.label,
      count,
      pct: pctVal,
      targetMin: a.targetMin,
      targetMax: a.targetMax,
      status,
    };
  });

  const carrierDist = Array.from(carrierCounts.entries())
    .map(([carrier, count]) => ({
      carrier,
      label: CONTENT_CARRIER_LABELS[carrier] || carrier,
      count,
    }))
    .sort((a, b) => b.count - a.count);

  const targetPageDist = Array.from(targetCounts.entries())
    .map(([url, count]) => ({ url, count }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);

  const weeklyTrend = Array.from(weekCounts.entries())
    .map(([week, count]) => ({ week, count }))
    .sort((a, b) => a.week.localeCompare(b.week))
    .slice(-8);

  let gsc28d: ProjectHealthStats["gsc28d"] = null;
  if (metricsSiteId) {
    const g = await db
      .prepare(
        `SELECT COUNT(*) AS days,
                COALESCE(SUM(clicks), 0) AS clicks,
                COALESCE(SUM(impressions), 0) AS impressions,
                COALESCE(SUM(position * impressions), 0) AS pos_weighted
         FROM metrics_gsc_daily
         WHERE metrics_site_id = ? AND date >= date('now', '-27 days')`,
      )
      .bind(metricsSiteId)
      .first<{ days: number; clicks: number; impressions: number; pos_weighted: number }>();
    if (g && g.days > 0) {
      gsc28d = {
        clicks: g.clicks,
        impressions: g.impressions,
        position: g.impressions > 0 ? Number((g.pos_weighted / g.impressions).toFixed(1)) : null,
      };
    }
  }

  return {
    totalActive,
    liveCount,
    pendingCount,
    indexedCount,
    dofollowCount,
    trafficChannelCount,
    anchorDist,
    carrierDist,
    targetPageDist,
    weeklyTrend,
    gsc28d,
  };
}
