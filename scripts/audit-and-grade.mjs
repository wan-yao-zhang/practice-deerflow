#!/usr/bin/env node
/**
 * One-command Backlink Audit & Grading Pipeline for Githubbox Backlink Workbench.
 *
 * What it does:
 *   1. Fetches all projects, resources, and submissions from GET /backlinks/api/audit-data
 *   2. Verifies published_url pages locally (HTTP status, link found, measured rel, ref/utm)
 *   3. Tracks submission age & Google indexing duration (submitted_at -> indexed_at in days)
 *   4. Computes objective S / A / B / C / skip grades and writes them back via POST /backlinks/api/audit-apply
 *   5. Prints a structured Chinese audit report (health, index speed, anchor balance, alerts)
 *
 * Usage:
 *   node scripts/audit-and-grade.mjs
 *   node scripts/audit-and-grade.mjs --base https://githubbox.info --dry-run
 *   node scripts/audit-and-grade.mjs --skip-fetch   # skip HTTP checking, only recompute grades & report
 */

const args = process.argv.slice(2);
function getArg(name, fallback) {
  const idx = args.indexOf(name);
  if (idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")) return args[idx + 1];
  return fallback;
}

const BASE = (getArg("--base", "https://githubbox.info") || "https://githubbox.info").replace(/\/+$/, "");
const DRY_RUN = args.includes("--dry-run");
const SKIP_FETCH = args.includes("--skip-fetch");

function diffDays(startIso, endIso = new Date().toISOString()) {
  if (!startIso || !endIso) return null;
  const s = Date.parse(startIso.includes("T") ? startIso : `${startIso.replace(" ", "T")}Z`);
  const e = Date.parse(endIso.includes("T") ? endIso : `${endIso.replace(" ", "T")}Z`);
  if (!Number.isFinite(s) || !Number.isFinite(e)) return null;
  return Math.max(0, Math.round(((e - s) / 86_400_000) * 10) / 10);
}

async function checkPublishedPage(publishedUrl, targetHost) {
  const cleanTarget = targetHost.trim().toLowerCase().replace(/^www\./, "");
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const res = await fetch(publishedUrl, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "user-agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
      },
    });
    clearTimeout(timer);
    if (!res.ok) {
      return { httpStatus: res.status, linkFound: false, measuredRel: null, hasUtmOrRef: false, error: `HTTP ${res.status}` };
    }
    const html = await res.text();
    const anchorRegex = /<a\b([^>]*)>/gi;
    let match;
    const rels = new Set();
    let found = false;
    let hasUtmOrRef = false;
    while ((match = anchorRegex.exec(html)) !== null) {
      const attrs = match[1] || "";
      const hrefMatch = attrs.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
      const href = (hrefMatch?.[1] || hrefMatch?.[2] || hrefMatch?.[3] || "").trim();
      if (!href) continue;
      try {
        const u = new URL(href, publishedUrl);
        const h = u.hostname.toLowerCase().replace(/^www\./, "");
        if (h === cleanTarget || h.endsWith(`.${cleanTarget}`)) {
          found = true;
          for (const k of u.searchParams.keys()) {
            const lk = k.toLowerCase();
            if (lk.startsWith("utm_") || lk === "ref") hasUtmOrRef = true;
          }
          const relMatch = attrs.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
          const relVal = (relMatch?.[1] || relMatch?.[2] || relMatch?.[3] || "").toLowerCase();
          if (relVal.includes("sponsored")) rels.add("sponsored");
          else if (relVal.includes("ugc")) rels.add("ugc");
          else if (relVal.includes("nofollow")) rels.add("nofollow");
          else rels.add("dofollow");
        }
      } catch {
        // ignore invalid href
      }
    }
    let measuredRel = null;
    if (found) {
      if (rels.has("dofollow") && rels.size === 1) measuredRel = "dofollow";
      else if (rels.has("dofollow")) measuredRel = "mixed";
      else if (rels.has("nofollow")) measuredRel = "nofollow";
      else if (rels.has("ugc")) measuredRel = "ugc";
      else if (rels.has("sponsored")) measuredRel = "sponsored";
    }
    return { httpStatus: res.status, linkFound: found, measuredRel, hasUtmOrRef, error: null };
  } catch (err) {
    return { httpStatus: null, linkFound: false, measuredRel: null, hasUtmOrRef: false, error: err.message };
  }
}

function computeRecommendedGrade(resource, subsForResource) {
  if (resource.practice_status === "skip" || resource.requires_badge) {
    return { grade: resource.grade || "unrated", is_seed: 0, skip_reason: resource.skip_reason };
  }
  const hasUtm = subsForResource.some((s) => s.has_utm_or_ref);
  if (hasUtm) {
    return { grade: "C", is_seed: 0, practice_status: "skip", skip_reason: "平台自动加ref/utm" };
  }

  const liveSubs = subsForResource.filter((s) => s.status === "live");
  const indexedSubs = liveSubs.filter((s) => s.google_indexed);
  const indexDaysList = indexedSubs
    .map((s) => diffDays(s.submitted_at || s.created_at, s.indexed_at))
    .filter((d) => d != null);
  const minIndexDays = indexDaysList.length ? Math.min(...indexDaysList) : null;
  const maxLiveUnindexedDays = liveSubs
    .filter((s) => !s.google_indexed)
    .map((s) => diffDays(s.submitted_at || s.created_at))
    .filter((d) => d != null)
    .reduce((a, b) => Math.max(a, b), 0);

  const isDofollow =
    resource.measured_rel === "dofollow" ||
    resource.measured_rel === "mixed" ||
    liveSubs.some((s) => s.measured_rel === "dofollow" || s.measured_rel === "mixed");
  const traffic = resource.monthly_traffic ?? 0;
  const dr = resource.dr ?? 0;
  const emergingCarrier = resource.content_carrier === "mcp" || resource.content_carrier === "skill";

  // S grade: verified live + Google indexed (especially <= 7 days) + value signal
  if (indexedSubs.length > 0 && ((minIndexDays != null && minIndexDays <= 7) || isDofollow || traffic >= 10_000 || resource.brings_traffic)) {
    return { grade: "S", is_seed: 1 };
  }
  // C grade: paid, or live > 30d still unindexed, or pending > 14d
  if (resource.pricing === "paid") {
    return { grade: "C", is_seed: 0 };
  }
  if (liveSubs.length > 0 && indexedSubs.length === 0 && maxLiveUnindexedDays > 30) {
    return { grade: "C", is_seed: 0 };
  }
  // A grade: free + live + clean + strong metric or traffic/emerging carrier
  if (liveSubs.length > 0 && (traffic >= 1_000 || dr >= 15 || resource.brings_traffic || emergingCarrier || isDofollow)) {
    return { grade: "A", is_seed: resource.is_seed ? 1 : 0 };
  }
  // B grade: live nofollow / small traffic diversity
  if (liveSubs.length > 0) {
    return { grade: "B", is_seed: 0 };
  }
  return { grade: resource.grade || "unrated", is_seed: resource.is_seed ? 1 : 0 };
}

async function main() {
  console.log(`\n[Audit] 拉取线上数据：${BASE}/backlinks/api/audit-data ...`);
  const res = await fetch(`${BASE}/backlinks/api/audit-data`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const { projects = [], resources = [], submissions = [] } = data;

  console.log(`[Audit] 站点 ${projects.length} 个 ｜ 总资源 ${resources.length} 个 ｜ 发链记录 ${submissions.length} 条\n`);

  const subUpdates = [];
  const resUpdates = [];
  const alerts = [];

  // 1. Live URL verification
  const toCheck = submissions.filter(
    (s) => (s.status === "live" || s.status === "pending_review") && s.published_url,
  );
  if (!SKIP_FETCH && toCheck.length > 0) {
    console.log(`[Audit] 开始实测核对 ${toCheck.length} 条带发布页 URL 的记录...`);
    for (const s of toCheck) {
      const v = await checkPublishedPage(s.published_url, s.project_host);
      s.http_status = v.httpStatus;
      s.link_found = v.linkFound ? 1 : 0;
      if (v.measuredRel) s.measured_rel = v.measuredRel;
      s.has_utm_or_ref = v.hasUtmOrRef ? 1 : 0;
      if (v.linkFound && s.status === "pending_review") s.status = "live";

      subUpdates.push({
        id: s.id,
        resource_id: s.resource_id,
        status: s.status,
        http_status: v.httpStatus,
        link_found: v.linkFound ? 1 : 0,
        measured_rel: v.measuredRel,
        has_utm_or_ref: v.hasUtmOrRef ? 1 : 0,
      });

      const tag = v.linkFound ? `✅ 链接在(${v.measuredRel})` : `⚠️ 未检出(${v.error || `HTTP ${v.httpStatus}`})`;
      console.log(`  - [${s.project_host}] ${s.root_domain} -> ${tag}${v.hasUtmOrRef ? " [含ref/utm!]" : ""}`);
      if (v.hasUtmOrRef) alerts.push(`红线：${s.root_domain} 自动添加了 ref/utm 参数`);
      if (!v.linkFound && s.status === "live") alerts.push(`掉链/异常：${s.project_host} 在 ${s.root_domain} 未检测到链接 (${v.error || v.httpStatus})`);
    }
  }

  // 2. Group submissions by resource & compute grades + index speed alerts
  const subsByRes = new Map();
  for (const s of submissions) {
    const arr = subsByRes.get(s.resource_id) || [];
    arr.push(s);
    subsByRes.set(s.resource_id, arr);

    const ageDays = diffDays(s.submitted_at || s.created_at);
    if (s.status === "pending_review" && ageDays != null && ageDays >= 14) {
      alerts.push(`审核超时：${s.project_host} @ ${s.root_domain} 已审核 ${ageDays} 天`);
    }
    if (s.status === "live" && !s.google_indexed && ageDays != null && ageDays >= 3) {
      alerts.push(`待查Google收录：${s.project_host} @ ${s.root_domain} 已上线 ${ageDays} 天 (${s.published_url || "缺URL"})`);
    }
  }

  for (const r of resources) {
    const rSubs = subsByRes.get(r.id) || [];
    const rec = computeRecommendedGrade(r, rSubs);
    const changed =
      rec.grade !== r.grade ||
      rec.is_seed !== r.is_seed ||
      (rec.practice_status && rec.practice_status !== r.practice_status);
    if (changed) {
      resUpdates.push({
        id: r.id,
        grade: rec.grade,
        is_seed: rec.is_seed,
        practice_status: rec.practice_status,
        skip_reason: rec.skip_reason,
      });
      console.log(`  [分级变更] ${r.root_domain}: ${r.grade} -> ${rec.grade}${rec.is_seed ? " (晋升种子)" : ""}`);
    }
  }

  // 3. Apply back to remote D1
  if (!DRY_RUN && (subUpdates.length > 0 || resUpdates.length > 0)) {
    const applyRes = await fetch(`${BASE}/backlinks/api/audit-apply`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ submissions: subUpdates, resources: resUpdates }),
    });
    const applyJson = await applyRes.json();
    console.log(`\n[Audit] 已回写线上工作台：`, JSON.stringify(applyJson));
  } else {
    console.log(`\n[Audit] ${DRY_RUN ? "--dry-run 模式，未回写" : "无需要变更的字段"}`);
  }

  // 4. Summary report
  const indexed = submissions.filter((s) => s.google_indexed);
  const indexSpeeds = indexed
    .map((s) => ({ domain: s.root_domain, host: s.project_host, days: diffDays(s.submitted_at || s.created_at, s.indexed_at) }))
    .filter((x) => x.days != null);

  console.log("\n================ 复检战报 ================");
  console.log(`总资源: ${resources.length} | 已上线记录: ${submissions.filter((s) => s.status === "live").length} | 已收录: ${indexed.length}`);
  if (indexSpeeds.length > 0) {
    const avg = (indexSpeeds.reduce((a, b) => a + b.days, 0) / indexSpeeds.length).toFixed(1);
    console.log(`平均收录耗时: ${avg} 天`);
    for (const x of indexSpeeds.slice(0, 10)) {
      console.log(`  · ${x.host} @ ${x.domain}: ${x.days} 天收录`);
    }
  } else {
    console.log(`收录耗时: 暂无已标收录记录（上线 3~7 天后去 /backlinks/reviews 点「查Google」并标收录）`);
  }
  if (alerts.length > 0) {
    console.log(`\n待处理告警 (${alerts.length}):`);
    for (const a of alerts.slice(0, 20)) console.log(`  - ${a}`);
  } else {
    console.log("\n待处理告警: 无");
  }
  console.log("==========================================\n");
}

main().catch((err) => {
  console.error("[Audit] Fatal:", err);
  process.exit(1);
});
