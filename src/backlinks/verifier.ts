import {
  PRACTICE_STATUS_PRIORITY,
  type PracticeStatus,
  safeJsonParse,
} from "../lib/backlink-types";

export interface LinkVerifyResult {
  httpStatus: number | null;
  linkFound: boolean;
  measuredRel: string | null;
  hasUtmOrRef: boolean;
  matchedHref: string | null;
  error: string | null;
}

/**
 * Fetch a published backlink page and inspect whether a clean link to `targetHost` exists,
 * what `rel` attributes it carries, and whether `utm_` / `ref=` was injected.
 */
export async function verifyPublishedLink(
  publishedUrl: string,
  targetHost: string,
  userAgent = "GithubboxBacklinkChecker/1.0 (+https://githubbox.info)",
): Promise<LinkVerifyResult> {
  const cleanTarget = targetHost.trim().toLowerCase().replace(/^www\./, "");
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const res = await fetch(publishedUrl, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "user-agent": userAgent,
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      },
    });
    clearTimeout(timer);

    const httpStatus = res.status;
    if (!res.ok) {
      return {
        httpStatus,
        linkFound: false,
        measuredRel: null,
        hasUtmOrRef: false,
        matchedHref: null,
        error: `HTTP ${httpStatus}`,
      };
    }

    const html = await res.text();
    const anchorRegex = /<a\b([^>]*)>/gi;
    let match: RegExpExecArray | null;
    const foundRels = new Set<string>();
    let matchedHref: string | null = null;
    let hasUtmOrRef = false;

    while ((match = anchorRegex.exec(html)) !== null) {
      const attrs = match[1] || "";
      const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const href = (hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || "").trim();
      if (!href) continue;

      let hrefHost = "";
      try {
        const u = new URL(href, publishedUrl);
        hrefHost = u.hostname.toLowerCase().replace(/^www\./, "");
        if (hrefHost === cleanTarget || hrefHost.endsWith(`.${cleanTarget}`)) {
          if (!matchedHref) matchedHref = u.toString();
          for (const key of u.searchParams.keys()) {
            const lk = key.toLowerCase();
            if (lk.startsWith("utm_") || lk === "ref") {
              hasUtmOrRef = true;
            }
          }
          const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
          const relVal = (relMatch?.[1] || relMatch?.[2] || relMatch?.[3] || "").toLowerCase();
          if (relVal.includes("sponsored")) foundRels.add("sponsored");
          else if (relVal.includes("ugc")) foundRels.add("ugc");
          else if (relVal.includes("nofollow")) foundRels.add("nofollow");
          else foundRels.add("dofollow");
        }
      } catch {
        // ignore invalid href
      }
    }

    if (!matchedHref) {
      return {
        httpStatus,
        linkFound: false,
        measuredRel: null,
        hasUtmOrRef: false,
        matchedHref: null,
        error: null,
      };
    }

    let measuredRel = "dofollow";
    if (foundRels.has("dofollow") && foundRels.size === 1) measuredRel = "dofollow";
    else if (foundRels.has("dofollow") && foundRels.size > 1) measuredRel = "mixed";
    else if (foundRels.has("nofollow")) measuredRel = "nofollow";
    else if (foundRels.has("ugc")) measuredRel = "ugc";
    else if (foundRels.has("sponsored")) measuredRel = "sponsored";

    return {
      httpStatus,
      linkFound: true,
      measuredRel,
      hasUtmOrRef,
      matchedHref,
      error: null,
    };
  } catch (err) {
    return {
      httpStatus: null,
      linkFound: false,
      measuredRel: null,
      hasUtmOrRef: false,
      matchedHref: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function checkUrlHttpStatus(
  url: string,
  userAgent = "GithubboxBacklinkChecker/1.0 (+https://githubbox.info)",
): Promise<number | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": userAgent },
    });
    clearTimeout(timer);
    return res.status;
  } catch {
    return null;
  }
}

/**
 * Compute days elapsed between two ISO/SQLite timestamps (returns null if invalid).
 */
export function diffDaysBetween(startIso: string | null | undefined, endIso: string | null | undefined): number | null {
  if (!startIso || !endIso) return null;
  const s = Date.parse(startIso.includes("T") ? startIso : `${startIso.replace(" ", "T")}Z`);
  const e = Date.parse(endIso.includes("T") ? endIso : `${endIso.replace(" ", "T")}Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  const days = (e - s) / 86_400_000;
  return days < 0 ? 0 : Math.round(days * 10) / 10;
}

/**
 * Roll up all submissions for a resource back into `bl_resources` fixed columns:
 * practice_status (5-level priority), measured_rel, measured_at, avg_index_days, used_sites_json.
 */
export async function syncResourceRollup(db: D1Database, resourceId: number): Promise<void> {
  const subs = await db
    .prepare(
      `SELECT s.status, s.measured_rel, s.last_checked_at, s.google_indexed,
              s.submitted_at, s.created_at, s.indexed_at, s.updated_at, p.host
       FROM bl_submissions s
       JOIN bl_projects p ON p.id = s.project_id
       WHERE s.resource_id = ?`,
    )
    .bind(resourceId)
    .all<{
      status: string;
      measured_rel: string | null;
      last_checked_at: string | null;
      google_indexed: number;
      submitted_at: string | null;
      created_at: string;
      indexed_at: string | null;
      updated_at: string;
      host: string;
    }>();

  const rows = subs.results || [];
  if (rows.length === 0) return;

  let bestStatus: PracticeStatus = "untested";
  let bestPrio = -1;
  let latestRel: string | null = null;
  let latestMeasuredAt: string | null = null;
  const usedSites = new Set<string>();
  const indexDurations: number[] = [];

  for (const r of rows) {
    if (r.status !== "draft" && r.status !== "skip") {
      usedSites.add(r.host);
    }
    const mapped: PracticeStatus =
      r.status === "draft" ? "untested" : (r.status as PracticeStatus);
    const prio = PRACTICE_STATUS_PRIORITY[mapped] ?? 0;
    if (prio > bestPrio) {
      bestPrio = prio;
      bestStatus = mapped;
    }
    if (r.measured_rel && (!latestMeasuredAt || (r.last_checked_at || r.updated_at) >= latestMeasuredAt)) {
      latestRel = r.measured_rel;
      latestMeasuredAt = r.last_checked_at || r.updated_at;
    }
    if (r.google_indexed && r.indexed_at) {
      const d = diffDaysBetween(r.submitted_at || r.created_at, r.indexed_at);
      if (d != null) indexDurations.push(d);
    }
  }

  const avgIndexDays =
    indexDurations.length > 0
      ? Math.round((indexDurations.reduce((a, b) => a + b, 0) / indexDurations.length) * 10) / 10
      : null;

  const current = await db
    .prepare(`SELECT used_sites_json, measured_rel, measured_at FROM bl_resources WHERE id = ?`)
    .bind(resourceId)
    .first<{ used_sites_json: string | null; measured_rel: string | null; measured_at: string | null }>();

  const existingUsed = safeJsonParse<string[]>(current?.used_sites_json, []);
  for (const h of existingUsed) usedSites.add(h);

  await db
    .prepare(
      `UPDATE bl_resources
       SET practice_status = ?,
           measured_rel = COALESCE(?, measured_rel),
           measured_at = COALESCE(?, measured_at),
           avg_index_days = COALESCE(?, avg_index_days),
           used_sites_json = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
    )
    .bind(
      bestStatus,
      latestRel,
      latestMeasuredAt,
      avgIndexDays,
      JSON.stringify(Array.from(usedSites)),
      resourceId,
    )
    .run();
}
