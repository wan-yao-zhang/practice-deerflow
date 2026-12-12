import { Hono } from "hono";
import {
  ANCHOR_TYPE_LABELS,
  ANCHOR_TYPES,
  AUTH_LABELS,
  AUTH_OPTIONS,
  COMMON_SKIP_REASONS,
  CONTENT_CARRIER_LABELS,
  CONTENT_CARRIERS,
  GRADE_LABELS,
  GRADES,
  PRACTICE_STATUS_LABELS,
  PRACTICE_STATUS_OPTIONS,
  PRICING_LABELS,
  PRICING_OPTIONS,
  RESOURCE_TYPE_LABELS,
  RESOURCE_TYPES,
  SUBMISSION_STATUS_LABELS,
  SUBMISSION_STATUS_OPTIONS,
  safeJsonParse,
  type AnchorType,
  type BlProjectRow,
  type BlResourceRow,
  type BlReviewRow,
  type BlSubmissionRow,
  type ContentCarrier,
  type PricingType,
  type ResourceGrade,
  type ResourceType,
  type SubmissionStatus,
  type TargetPageItem,
} from "../lib/backlink-types";
import {
  extractRootDomain,
  inferContentCarrier,
  inferResourceType,
  parseSemrushOrUrlInput,
} from "../backlinks/parser";
import { getProjectHealthStats } from "../backlinks/stats";
import { checkUrlHttpStatus, diffDaysBetween, syncResourceRollup, verifyPublishedLink } from "../backlinks/verifier";
import { toShanghai } from "../lib/time";
import { escapeHtml, layout } from "./layout";

type AppEnv = { Bindings: Env };

export const backlinksRoutes = new Hono<AppEnv>();

function flashUrl(path: string, msg: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return `${path}${sep}flash=${encodeURIComponent(msg)}`;
}

function fmtTraffic(n: number | null | undefined): string {
  if (n == null) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function gradeBadge(grade: string | null | undefined, isSeed = 0, bringsTraffic = 0): string {
  const g = grade || "unrated";
  const label = g === "unrated" ? "未评" : `${g}级`;
  return `<span class="grade grade-${escapeHtml(g)}">${escapeHtml(label)}</span>${
    isSeed ? ` <span class="chip pill-seed">种子</span>` : ""
  }${bringsTraffic ? ` <span class="chip pill-traffic">可引流</span>` : ""}`;
}

function statusPill(status: string, labels: Record<string, string>): string {
  return `<span class="chip pill-${escapeHtml(status)}">${escapeHtml(labels[status] || status)}</span>`;
}

function subNav(active: "daily" | "resources" | "import" | "projects" | "reviews", projectId?: number): string {
  const q = projectId ? `?project_id=${projectId}` : "";
  const link = (id: string, href: string, label: string) =>
    `<a class="${active === id ? "active" : ""}" href="${href}">${label}</a>`;
  return `<div class="subnav">
    ${link("daily", `/backlinks${q}`, "每日执行")}
    ${link("resources", `/backlinks/resources`, "总资源库")}
    ${link("import", `/backlinks/import`, "Semrush 导入 / 收集")}
    ${link("projects", `/backlinks/projects`, "站点档案")}
    ${link("reviews", `/backlinks/reviews${q}`, "复盘与巡检")}
  </div>`;
}

async function getAllProjects(db: D1Database): Promise<BlProjectRow[]> {
  const res = await db
    .prepare(`SELECT * FROM bl_projects ORDER BY id ASC`)
    .all<BlProjectRow>();
  return res.results || [];
}

/* ============================================================================
 * 1. DAILY EXECUTION WORKBENCH: GET /backlinks
 * ========================================================================== */
backlinksRoutes.get("/", async (c) => {
  const db = c.env.DB;
  const projects = await getAllProjects(db);
  const reqProjectId = Number(c.req.query("project_id") || 0);
  const currentProject =
    projects.find((p) => p.id === reqProjectId) || projects[0] || null;
  const statusFilter = (c.req.query("status") || "active").trim();
  const carrierFilter = (c.req.query("carrier") || "").trim();
  const trafficOnly = c.req.query("traffic") === "1";

  // Pinned rules from reviews
  const pinnedRes = await db
    .prepare(
      `SELECT id, title, rule_summary, conclusions, project_id
       FROM bl_reviews
       WHERE is_pinned_rule = 1
       ORDER BY updated_at DESC LIMIT 5`,
    )
    .all<BlReviewRow>();
  const pinnedRules = pinnedRes.results || [];

  const pinnedBanner = pinnedRules.length
    ? `<div class="rule-banner">
        <strong>置顶复盘规则（Playbook）：</strong>
        <ul style="margin:6px 0 0 18px;padding:0">
          ${pinnedRules
            .map(
              (r) =>
                `<li>${escapeHtml(r.rule_summary || r.conclusions || r.title)} <a class="muted" href="/backlinks/reviews#review-${r.id}">[查看]</a></li>`,
            )
            .join("")}
        </ul>
      </div>`
    : "";

  if (!currentProject) {
    const body = `${subNav("daily")}${pinnedBanner}
      <div class="card">
        <h2>还没有站点档案</h2>
        <p class="muted">先去 <a href="/backlinks/projects">站点档案</a> 添加你的第一个出海站点，再开始每日发外链。</p>
      </div>`;
    return c.html(layout({ title: "外链工作台", active: "backlinks", body, flash: c.req.query("flash") || null }));
  }

  const targetPages = safeJsonParse<TargetPageItem[]>(currentProject.target_pages_json, [
    { url: `https://${currentProject.host}/`, label: "首页", kind: "home" },
  ]);

  const health = await getProjectHealthStats(db, currentProject.id, currentProject.metrics_site_id);

  // Build submissions query
  let subSql = `
    SELECT s.*, r.root_domain, r.name AS resource_name, r.submit_url,
           r.resource_type, r.content_carrier, r.brings_traffic, r.grade, r.is_seed, r.dr, r.monthly_traffic
    FROM bl_submissions s
    JOIN bl_resources r ON r.id = s.resource_id
    WHERE s.project_id = ?
  `;
  const subParams: unknown[] = [currentProject.id];
  if (statusFilter === "active") {
    subSql += ` AND s.status IN ('draft', 'pending_review', 'todo_retry', 'paused')`;
  } else if (statusFilter !== "all") {
    subSql += ` AND s.status = ?`;
    subParams.push(statusFilter);
  }
  subSql += ` ORDER BY CASE s.status WHEN 'draft' THEN 1 WHEN 'todo_retry' THEN 2 WHEN 'pending_review' THEN 3 WHEN 'paused' THEN 4 WHEN 'live' THEN 5 ELSE 6 END, s.updated_at DESC LIMIT 80`;
  const subsRes = await db.prepare(subSql).bind(...subParams).all<BlSubmissionRow>();
  const submissions = subsRes.results || [];

  // Recommended unused resources for this project (S seed & traffic channels first -> A -> B -> unrated -> C)
  const recWhere: string[] = [
    `r.practice_status != 'skip'`,
    `NOT EXISTS (SELECT 1 FROM bl_submissions s WHERE s.project_id = ? AND s.resource_id = r.id)`,
  ];
  const recParams: unknown[] = [currentProject.id];
  if (carrierFilter) {
    recWhere.push(`r.content_carrier = ?`);
    recParams.push(carrierFilter);
  }
  if (trafficOnly) {
    recWhere.push(`r.brings_traffic = 1`);
  }
  const recRes = await db
    .prepare(
      `SELECT r.*
       FROM bl_resources r
       WHERE ${recWhere.join(" AND ")}
       ORDER BY
         r.is_seed DESC,
         r.brings_traffic DESC,
         CASE r.grade WHEN 'S' THEN 1 WHEN 'A' THEN 2 WHEN 'B' THEN 3 WHEN 'unrated' THEN 4 ELSE 5 END ASC,
         COALESCE(r.dr, -1) DESC,
         COALESCE(r.monthly_traffic, -1) DESC
       LIMIT 15`,
    )
    .bind(...recParams)
    .all<BlResourceRow>();
  const recommendations = recRes.results || [];

  // Anchor health tip
  const lowAnchors = health.anchorDist.filter((a) => a.status === "low").map((a) => `${a.label}(${a.pct}%)`);
  const highAnchors = health.anchorDist.filter((a) => a.status === "high").map((a) => `${a.label}(${a.pct}%)`);
  const anchorTip =
    health.totalActive < 5
      ? `当前有效外链 ${health.totalActive} 条，建议起步以「裸链 40% + 品牌词 30%」为主，Profile 指向首页，导航站/文章指向核心内页。`
      : [
          lowAnchors.length ? `偏低建议补：${lowAnchors.join("、")}` : "",
          highAnchors.length ? `偏高注意稀释：${highAnchors.join("、")}` : "",
        ]
          .filter(Boolean)
          .join(" ｜ ") || "锚文本比例健康，保持当前自然节奏。";

  const copyScript = `<script>
    function copyText(text, btn) {
      navigator.clipboard.writeText(text).then(() => {
        const old = btn.textContent;
        btn.textContent = "已复制";
        setTimeout(() => (btn.textContent = old), 1200);
      });
    }
  </script>`;

  const submissionRowsHtml = submissions
    .map((s) => {
      const targetOptions = targetPages
        .map(
          (tp) =>
            `<option value="${escapeHtml(tp.url)}"${s.target_url === tp.url ? " selected" : ""}>${escapeHtml(tp.label)} (${escapeHtml(tp.url)})</option>`,
        )
        .join("");
      const hasCustomTarget = s.target_url && !targetPages.some((tp) => tp.url === s.target_url);

      return `<div class="card" style="background:var(--panel2);margin-bottom:10px;padding:12px">
        <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:center;margin-bottom:8px">
          <div>
            ${gradeBadge(s.grade, s.is_seed, s.brings_traffic)}
            <a href="/backlinks/resources/${s.resource_id}" style="font-weight:700;margin-left:6px">${escapeHtml(s.root_domain || "")}</a>
            <span class="chip">${escapeHtml(RESOURCE_TYPE_LABELS[s.resource_type || "other"] || "")}</span>
            ${s.content_carrier && s.content_carrier !== "general" ? `<span class="chip">${escapeHtml(CONTENT_CARRIER_LABELS[s.content_carrier] || s.content_carrier)}</span>` : ""}
            ${statusPill(s.status, SUBMISSION_STATUS_LABELS)}
            ${s.measured_rel ? `<span class="chip">${escapeHtml(s.measured_rel)}</span>` : ""}
            ${
              s.google_indexed
                ? `<span class="chip pill-live">Google已收录${(() => {
                    const d = diffDaysBetween(s.submitted_at || s.created_at, s.indexed_at);
                    return d != null ? ` · ${d}天` : "";
                  })()}</span>`
                : s.status === "live"
                  ? `<span class="chip">已上线 ${diffDaysBetween(s.submitted_at || s.created_at, new Date().toISOString()) ?? 0}天未收</span>`
                  : ""
            }
            ${s.has_utm_or_ref ? `<span class="chip pill-skip">含ref/utm</span>` : ""}
            ${s.dr != null ? `<span class="muted" style="font-size:12px;margin-left:6px">DR ${s.dr}</span>` : ""}
            ${s.monthly_traffic != null ? `<span class="muted" style="font-size:12px;margin-left:6px">流量 ${fmtTraffic(s.monthly_traffic)}</span>` : ""}
          </div>
          <div class="actions">
            ${s.submit_url ? `<a class="btn secondary btn-sm" href="${escapeHtml(s.submit_url)}" target="_blank" rel="noopener">打开提交页</a>` : `<a class="btn secondary btn-sm" href="https://${escapeHtml(s.root_domain || "")}" target="_blank" rel="noopener">打开官网</a>`}
            ${
              s.published_url
                ? `<form method="post" action="/backlinks/submissions/${s.id}/verify" style="display:inline">
                    <input type="hidden" name="redirect" value="/backlinks?project_id=${currentProject.id}&status=${escapeHtml(statusFilter)}" />
                    <button type="submit" class="btn-sm">核对链接</button>
                  </form>`
                : ""
            }
            ${
              s.status === "live" && !s.google_indexed
                ? `<form method="post" action="/backlinks/submissions/${s.id}/index" style="display:inline">
                    <input type="hidden" name="promote_seed" value="1" />
                    <input type="hidden" name="redirect" value="/backlinks?project_id=${currentProject.id}&status=${escapeHtml(statusFilter)}" />
                    <button type="submit" class="btn-sm secondary">标已收录+升S</button>
                  </form>`
                : ""
            }
          </div>
        </div>
        <form method="post" action="/backlinks/submissions/${s.id}/update" class="filters" style="gap:6px">
          <input type="hidden" name="redirect" value="/backlinks?project_id=${currentProject.id}&status=${escapeHtml(statusFilter)}" />
          <label>状态
            <select name="status" style="min-width:105px">
              ${SUBMISSION_STATUS_OPTIONS.map((o) => `<option value="${o.value}"${s.status === o.value ? " selected" : ""}>${o.label}</option>`).join("")}
            </select>
          </label>
          <label>目标页
            <select name="target_url" style="min-width:170px;max-width:240px">
              ${targetOptions}
              ${hasCustomTarget ? `<option value="${escapeHtml(s.target_url || "")}" selected>${escapeHtml(s.target_url || "")}</option>` : ""}
            </select>
          </label>
          <label>锚文本类型
            <select name="anchor_type" style="min-width:115px">
              ${ANCHOR_TYPES.map((a) => `<option value="${a.value}"${s.anchor_type === a.value ? " selected" : ""}>${a.label}</option>`).join("")}
            </select>
          </label>
          <label>锚文本内容
            <input type="text" name="anchor_text" value="${escapeHtml(s.anchor_text || "")}" placeholder="如品牌词/长尾词" style="min-width:120px" />
          </label>
          <label>发布页 URL
            <input type="url" name="published_url" value="${escapeHtml(s.published_url || "")}" placeholder="https://..." style="min-width:200px" />
          </label>
          <label>账号/备注（或不做原因）
            <input type="text" name="notes" value="${escapeHtml(s.notes || s.account_note || "")}" placeholder="注册邮箱/踩坑/不做原因" style="min-width:180px" />
          </label>
          <button type="submit" class="btn-sm">保存回写</button>
        </form>
        ${
          s.last_checked_at
            ? `<div class="muted" style="font-size:12px;margin-top:6px">最近核对：${escapeHtml(toShanghai(s.last_checked_at))} · HTTP ${s.http_status ?? "—"} · 链接${s.link_found ? "在页内" : "未检测到"} · rel=${escapeHtml(s.measured_rel || "—")}</div>`
            : ""
        }
      </div>`;
    })
    .join("");

  const recRowsHtml = recommendations
    .map((r) => {
      const samples = safeJsonParse<string[]>(r.sample_urls_json, []);
      const defaultTarget =
        r.resource_type === "profile"
          ? targetPages.find((t) => t.kind === "home")?.url || targetPages[0]?.url || ""
          : targetPages.find((t) => t.kind === "feature")?.url || targetPages[0]?.url || "";
      return `<tr>
        <td>
          ${gradeBadge(r.grade, r.is_seed, r.brings_traffic)}
          <a href="/backlinks/resources/${r.id}" style="font-weight:600;margin-left:4px">${escapeHtml(r.root_domain)}</a>
          ${r.alias_group ? `<span class="chip">同平台:${escapeHtml(r.alias_group)}</span>` : ""}
          ${r.citation_angle ? `<div class="muted" style="font-size:12px">切入点：${escapeHtml(r.citation_angle)}</div>` : ""}
          ${samples[0] ? `<div class="url"><a href="${escapeHtml(samples[0])}" target="_blank" rel="noopener">竞品示例页 ↗</a></div>` : ""}
        </td>
        <td>${escapeHtml(RESOURCE_TYPE_LABELS[r.resource_type] || r.resource_type)} · ${escapeHtml(CONTENT_CARRIER_LABELS[r.content_carrier || "general"] || "通用")} / ${escapeHtml(PRICING_LABELS[r.pricing] || r.pricing)}</td>
        <td>${r.dr ?? "—"} / ${fmtTraffic(r.monthly_traffic)}</td>
        <td>${statusPill(r.practice_status, PRACTICE_STATUS_LABELS)} ${r.measured_rel ? `<span class="chip">${escapeHtml(r.measured_rel)}</span>` : ""}</td>
        <td>
          <div class="actions">
            <form method="post" action="/backlinks/submissions/add-draft" style="display:inline">
              <input type="hidden" name="project_id" value="${currentProject.id}" />
              <input type="hidden" name="resource_id" value="${r.id}" />
              <input type="hidden" name="target_url" value="${escapeHtml(defaultTarget)}" />
              <button type="submit" class="btn-sm">+ 加入草案</button>
            </form>
            <form method="post" action="/backlinks/resources/${r.id}/quick-skip" style="display:inline">
              <input type="hidden" name="redirect" value="/backlinks?project_id=${currentProject.id}&status=${escapeHtml(statusFilter)}" />
              <select name="skip_reason" style="min-width:110px;padding:4px 6px;font-size:12px">
                ${COMMON_SKIP_REASONS.map((rs) => `<option value="${escapeHtml(rs)}">${escapeHtml(rs)}</option>`).join("")}
              </select>
              <button type="submit" class="btn-sm danger">不做</button>
            </form>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const body = `
    ${subNav("daily", currentProject.id)}
    ${pinnedBanner}
    <div class="card">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px">
        <form method="get" action="/backlinks" class="filters">
          <label>当前推进站点
            <select name="project_id" onchange="this.form.submit()">
              ${projects.map((p) => `<option value="${p.id}"${p.id === currentProject.id ? " selected" : ""}>${escapeHtml(p.display_name)} (${escapeHtml(p.host)})</option>`).join("")}
            </select>
          </label>
          <label>队列筛选
            <select name="status" onchange="this.form.submit()">
              <option value="active"${statusFilter === "active" ? " selected" : ""}>待推进（草案/审核/补发/暂缓）</option>
              <option value="draft"${statusFilter === "draft" ? " selected" : ""}>仅今日草案</option>
              <option value="live"${statusFilter === "live" ? " selected" : ""}>已上线</option>
              <option value="pending_review"${statusFilter === "pending_review" ? " selected" : ""}>审核中</option>
              <option value="paused"${statusFilter === "paused" ? " selected" : ""}>暂缓</option>
              <option value="all"${statusFilter === "all" ? " selected" : ""}>全部记录</option>
            </select>
          </label>
        </form>
        <div class="actions">
          <a class="btn secondary btn-sm" href="/backlinks/projects/${currentProject.id}">编辑站点资料卡</a>
          <a class="btn secondary btn-sm" href="/backlinks/reviews?project_id=${currentProject.id}">查看复盘与体检</a>
        </div>
      </div>

      <div class="kpi-grid">
        <div class="kpi"><div class="lb">已上线</div><div class="vl" style="color:var(--accent2)">${health.liveCount}</div></div>
        <div class="kpi"><div class="lb">Google 已收录</div><div class="vl" style="color:#fde68a">${health.indexedCount}</div></div>
        <div class="kpi"><div class="lb">审核中</div><div class="vl" style="color:var(--warn)">${health.pendingCount}</div></div>
        <div class="kpi"><div class="lb">实测 Dofollow</div><div class="vl">${health.dofollowCount}</div></div>
        ${
          health.gsc28d
            ? `<div class="kpi"><div class="lb">GSC 28天曝光 / 点击</div><div class="vl" style="font-size:18px">${health.gsc28d.impressions} / ${health.gsc28d.clicks}</div></div>`
            : ""
        }
      </div>

      <div style="background:var(--bg);border:1px solid var(--border);border-radius:8px;padding:10px 12px;font-size:13px;margin-bottom:10px">
        <strong>锚文本健康提示：</strong><span class="muted">${escapeHtml(anchorTip)}</span>
      </div>

      <details>
        <summary style="cursor:pointer;font-size:13px;color:#93c5fd">展开一键复制资料卡（创始人 / 邮箱 / 简介 / 目标页）</summary>
        <div style="margin-top:10px;display:grid;gap:8px;font-size:13px">
          <div>
            <strong>站名：</strong>${escapeHtml(currentProject.display_name)}
            <button type="button" class="btn-sm secondary" onclick="copyText(${escapeHtml(JSON.stringify(currentProject.display_name))}, this)">复制</button>
            <strong style="margin-left:12px">注册邮箱：</strong>${escapeHtml(currentProject.register_email || `hi@${currentProject.host}`)}
            <button type="button" class="btn-sm secondary" onclick="copyText(${escapeHtml(JSON.stringify(currentProject.register_email || `hi@${currentProject.host}`))}, this)">复制</button>
            ${
              currentProject.founder_name
                ? `<strong style="margin-left:12px">创始人：</strong>${escapeHtml(currentProject.founder_name)}
                   <button type="button" class="btn-sm secondary" onclick="copyText(${escapeHtml(JSON.stringify(currentProject.founder_name))}, this)">复制</button>`
                : ""
            }
          </div>
          ${
            currentProject.short_desc
              ? `<div><strong>短简介：</strong><span class="muted">${escapeHtml(currentProject.short_desc)}</span>
                 <button type="button" class="btn-sm secondary" onclick="copyText(${escapeHtml(JSON.stringify(currentProject.short_desc))}, this)">复制</button></div>`
              : ""
          }
          <div>
            <strong>目标页：</strong>
            ${targetPages
              .map(
                (tp) =>
                  `<span class="chip">${escapeHtml(tp.label)} ${tp.http_status ? `(${tp.http_status})` : ""}</span>
                   <button type="button" class="btn-sm secondary" onclick="copyText(${escapeHtml(JSON.stringify(tp.url))}, this)">复制URL</button>`,
              )
              .join(" ")}
          </div>
        </div>
      </details>
    </div>

    <div class="card">
      <h2>执行队列（${submissions.length}）</h2>
      ${
        submissions.length === 0
          ? `<div class="empty">当前筛选下还没有发链记录。从下方「推荐资源」挑几个加入今日草案吧！</div>`
          : submissionRowsHtml
      }
    </div>

    <div class="card">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px;margin-bottom:10px">
        <h2 style="margin:0">推荐候选（本站未用 · S 级种子 &amp; 可引流优先）</h2>
        <form method="get" action="/backlinks" class="filters">
          <input type="hidden" name="project_id" value="${currentProject.id}" />
          <input type="hidden" name="status" value="${escapeHtml(statusFilter)}" />
          <select name="carrier" onchange="this.form.submit()" style="min-width:110px;padding:5px 8px;font-size:12px">
            <option value="">全部内容载体</option>
            ${CONTENT_CARRIERS.map((cr) => `<option value="${cr.value}"${carrierFilter === cr.value ? " selected" : ""}>${cr.label}</option>`).join("")}
          </select>
          <label style="flex-direction:row;align-items:center;gap:5px;font-size:12px;color:var(--text)">
            <input type="checkbox" name="traffic" value="1"${trafficOnly ? " checked" : ""} onchange="this.form.submit()" /> 仅看可引流
          </label>
        </form>
      </div>
      ${
        recommendations.length === 0
          ? `<div class="empty">总资源库里暂无未用候选，去 <a href="/backlinks/import">Semrush 导入 / 收集</a> 进一批新货吧。</div>`
          : `<table>
              <thead><tr><th>平台 / 竞品示例页</th><th>类型 / 收费</th><th>DR / 月流量</th><th>总库实测</th><th>快捷操作</th></tr></thead>
              <tbody>${recRowsHtml}</tbody>
            </table>`
      }
    </div>
    ${copyScript}
  `;

  return c.html(
    layout({ title: `外链工作台 · ${currentProject.display_name}`, active: "backlinks", body, flash: c.req.query("flash") || null }),
  );
});

/* Add draft submission */
backlinksRoutes.post("/submissions/add-draft", async (c) => {
  const form = await c.req.formData();
  const projectId = Number(form.get("project_id") || 0);
  const resourceId = Number(form.get("resource_id") || 0);
  const targetUrl = String(form.get("target_url") || "").trim();
  if (!projectId || !resourceId) return c.redirect(flashUrl("/backlinks", "参数无效"));

  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO bl_submissions (project_id, resource_id, status, target_url, anchor_type)
     VALUES (?, ?, 'draft', ?, 'naked')`,
  )
    .bind(projectId, resourceId, targetUrl || null)
    .run();

  return c.redirect(flashUrl(`/backlinks?project_id=${projectId}`, "已加入今日草案"));
});

/* Update submission & roll up to bl_resources */
backlinksRoutes.post("/submissions/:id/update", async (c) => {
  const id = Number(c.req.param("id"));
  const form = await c.req.formData();
  const status = String(form.get("status") || "draft") as SubmissionStatus;
  const targetUrl = String(form.get("target_url") || "").trim() || null;
  const anchorType = String(form.get("anchor_type") || "naked") as AnchorType;
  const anchorText = String(form.get("anchor_text") || "").trim() || null;
  const publishedUrl = String(form.get("published_url") || "").trim() || null;
  const notes = String(form.get("notes") || "").trim() || null;
  const redirect = String(form.get("redirect") || "/backlinks");

  const sub = await c.env.DB.prepare(`SELECT resource_id, submitted_at FROM bl_submissions WHERE id = ?`)
    .bind(id)
    .first<{ resource_id: number; submitted_at: string | null }>();
  if (!sub) return c.redirect(flashUrl(redirect, "记录不存在"));

  const submittedAt =
    sub.submitted_at || (status === "live" || status === "pending_review" ? new Date().toISOString() : null);

  await c.env.DB.prepare(
    `UPDATE bl_submissions
     SET status = ?, target_url = ?, anchor_type = ?, anchor_text = ?,
         published_url = ?, notes = ?, submitted_at = ?, updated_at = datetime('now')
     WHERE id = ?`,
  )
    .bind(status, targetUrl, anchorType, anchorText, publishedUrl, notes, submittedAt, id)
    .run();

  if (status === "skip" && notes) {
    await c.env.DB.prepare(
      `UPDATE bl_resources SET skip_reason = COALESCE(skip_reason, ?), updated_at = datetime('now') WHERE id = ?`,
    )
      .bind(notes, sub.resource_id)
      .run();
  }
  await syncResourceRollup(c.env.DB, sub.resource_id);
  return c.redirect(flashUrl(redirect, "已保存并回写总资源库"));
});

/* One-click verify published URL */
backlinksRoutes.post("/submissions/:id/verify", async (c) => {
  const id = Number(c.req.param("id"));
  const form = await c.req.formData();
  const redirect = String(form.get("redirect") || "/backlinks");

  const row = await c.env.DB.prepare(
    `SELECT s.id, s.resource_id, s.published_url, p.host
     FROM bl_submissions s
     JOIN bl_projects p ON p.id = s.project_id
     WHERE s.id = ?`,
  )
    .bind(id)
    .first<{ id: number; resource_id: number; published_url: string | null; host: string }>();

  if (!row || !row.published_url) {
    return c.redirect(flashUrl(redirect, "请先填写发布页 URL 再核对"));
  }

  const res = await verifyPublishedLink(row.published_url, row.host, c.env.USER_AGENT);
  await c.env.DB.prepare(
    `UPDATE bl_submissions
     SET http_status = ?, link_found = ?, measured_rel = COALESCE(?, measured_rel),
         has_utm_or_ref = ?, last_checked_at = datetime('now'),
         status = CASE WHEN ? = 1 THEN 'live' ELSE status END,
         updated_at = datetime('now')
     WHERE id = ?`,
  )
    .bind(
      res.httpStatus,
      res.linkFound ? 1 : 0,
      res.measuredRel,
      res.hasUtmOrRef ? 1 : 0,
      res.linkFound ? 1 : 0,
      id,
    )
    .run();

  await syncResourceRollup(c.env.DB, row.resource_id);
  const msg = res.error
    ? `核对异常：${res.error}`
    : res.linkFound
      ? `核对通过：HTTP ${res.httpStatus} · 链接存在 · rel=${res.measuredRel}${res.hasUtmOrRef ? "（警告：含ref/utm）" : ""}`
      : `核对完成：HTTP ${res.httpStatus} · 未检测到指向 ${row.host} 的链接`;
  return c.redirect(flashUrl(redirect, msg));
});

/* Mark Google indexed (+ optionally promote resource to S seed) */
backlinksRoutes.post("/submissions/:id/index", async (c) => {
  const id = Number(c.req.param("id"));
  const form = await c.req.formData();
  const promoteSeed = form.get("promote_seed") === "1";
  const redirect = String(form.get("redirect") || "/backlinks");

  const sub = await c.env.DB.prepare(`SELECT resource_id FROM bl_submissions WHERE id = ?`)
    .bind(id)
    .first<{ resource_id: number }>();
  if (!sub) return c.redirect(flashUrl(redirect, "记录不存在"));

  await c.env.DB.prepare(
    `UPDATE bl_submissions
     SET google_indexed = 1, indexed_at = datetime('now'), status = 'live', updated_at = datetime('now')
     WHERE id = ?`,
  )
    .bind(id)
    .run();

  if (promoteSeed) {
    await c.env.DB.prepare(
      `UPDATE bl_resources
       SET is_seed = 1, grade = 'S', updated_at = datetime('now')
       WHERE id = ?`,
    )
      .bind(sub.resource_id)
      .run();
  }
  await syncResourceRollup(c.env.DB, sub.resource_id);
  return c.redirect(flashUrl(redirect, promoteSeed ? "已标 Google 收录，并晋升为 S 级种子外链" : "已标为 Google 已收录"));
});

/* ============================================================================
 * 2. MASTER RESOURCE LIBRARY: GET /backlinks/resources
 * ========================================================================== */
backlinksRoutes.get("/resources", async (c) => {
  const db = c.env.DB;
  const grade = (c.req.query("grade") || "").trim();
  const status = (c.req.query("status") || "").trim();
  const type = (c.req.query("type") || "").trim();
  const carrier = (c.req.query("carrier") || "").trim();
  const pricing = (c.req.query("pricing") || "").trim();
  const seedOnly = c.req.query("seed") === "1";
  const trafficOnly = c.req.query("traffic") === "1";
  const q = (c.req.query("q") || "").trim().toLowerCase();

  const where: string[] = [];
  const params: unknown[] = [];
  if (grade) {
    where.push("grade = ?");
    params.push(grade);
  }
  if (status) {
    where.push("practice_status = ?");
    params.push(status);
  }
  if (type) {
    where.push("resource_type = ?");
    params.push(type);
  }
  if (carrier) {
    where.push("content_carrier = ?");
    params.push(carrier);
  }
  if (pricing) {
    where.push("pricing = ?");
    params.push(pricing);
  }
  if (seedOnly) {
    where.push("is_seed = 1");
  }
  if (trafficOnly) {
    where.push("brings_traffic = 1");
  }
  if (q) {
    where.push("(root_domain LIKE ? OR name LIKE ? OR source_batch LIKE ? OR findings LIKE ? OR skip_reason LIKE ? OR citation_angle LIKE ?)");
    const like = `%${q}%`;
    params.push(like, like, like, like, like, like);
  }

  const sql = `
    SELECT * FROM bl_resources
    ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    ORDER BY
      is_seed DESC,
      brings_traffic DESC,
      CASE grade WHEN 'S' THEN 1 WHEN 'A' THEN 2 WHEN 'B' THEN 3 WHEN 'unrated' THEN 4 ELSE 5 END ASC,
      COALESCE(dr, -1) DESC,
      COALESCE(monthly_traffic, -1) DESC,
      id DESC
    LIMIT 200
  `;
  const rows = (await db.prepare(sql).bind(...params).all<BlResourceRow>()).results || [];

  const counts = await db
    .prepare(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN is_seed = 1 THEN 1 ELSE 0 END) AS seeds,
        SUM(CASE WHEN brings_traffic = 1 THEN 1 ELSE 0 END) AS traffic_cnt,
        SUM(CASE WHEN grade = 'S' THEN 1 ELSE 0 END) AS g_s,
        SUM(CASE WHEN grade = 'A' THEN 1 ELSE 0 END) AS g_a,
        SUM(CASE WHEN practice_status = 'live' THEN 1 ELSE 0 END) AS live_cnt,
        SUM(CASE WHEN practice_status = 'skip' THEN 1 ELSE 0 END) AS skip_cnt
       FROM bl_resources`,
    )
    .first<{ total: number; seeds: number; traffic_cnt: number; g_s: number; g_a: number; live_cnt: number; skip_cnt: number }>();

  const rowsHtml = rows
    .map((r) => {
      const used = safeJsonParse<string[]>(r.used_sites_json, []);
      const samples = safeJsonParse<string[]>(r.sample_urls_json, []);
      return `<tr>
        <td>
          <div>
            ${gradeBadge(r.grade, r.is_seed, r.brings_traffic)}
            <a href="/backlinks/resources/${r.id}" style="font-weight:700;margin-left:4px">${escapeHtml(r.root_domain)}</a>
            ${r.alias_group ? `<span class="chip">同平台:${escapeHtml(r.alias_group)}</span>` : ""}
          </div>
          <div class="muted" style="font-size:12px">
            ${escapeHtml(RESOURCE_TYPE_LABELS[r.resource_type] || r.resource_type)} · 载体:${escapeHtml(CONTENT_CARRIER_LABELS[r.content_carrier || "general"] || "通用")} · ${escapeHtml(r.language)} · ${escapeHtml(PRICING_LABELS[r.pricing] || r.pricing)}
            ${r.source_batch ? ` · 批次:${escapeHtml(r.source_batch)}` : ""}
          </div>
          ${r.citation_angle ? `<div class="muted" style="font-size:12px;color:#93c5fd">切入点：${escapeHtml(r.citation_angle.slice(0, 60))}</div>` : ""}
          ${samples[0] ? `<div class="url"><a href="${escapeHtml(samples[0])}" target="_blank" rel="noopener">示例页 ↗</a></div>` : ""}
        </td>
        <td>
          <strong>${r.dr ?? "—"}</strong> / ${fmtTraffic(r.monthly_traffic)}
        </td>
        <td>
          ${statusPill(r.practice_status, PRACTICE_STATUS_LABELS)}
          ${r.measured_rel ? `<span class="chip">${escapeHtml(r.measured_rel)}</span>` : ""}
          ${r.avg_index_days != null ? `<span class="chip pill-seed">均收 ${r.avg_index_days}天</span>` : ""}
          ${r.skip_reason ? `<div class="muted" style="font-size:12px;color:#fca5a5">${escapeHtml(r.skip_reason)}</div>` : ""}
          ${r.findings ? `<div class="muted" style="font-size:12px">${escapeHtml(r.findings.slice(0, 60))}</div>` : ""}
        </td>
        <td>
          ${used.length ? used.map((h) => `<span class="chip">${escapeHtml(h)}</span>`).join("") : `<span class="muted">未用</span>`}
        </td>
        <td>
          <form method="post" action="/backlinks/resources/${r.id}/grade" style="display:flex;gap:4px;align-items:center">
            <input type="hidden" name="redirect" value="${escapeHtml(c.req.url)}" />
            <select name="grade" style="min-width:78px;padding:4px 6px;font-size:12px">
              ${GRADES.map((g) => `<option value="${g.value}"${r.grade === g.value ? " selected" : ""}>${g.value === "unrated" ? "未评" : g.value + "级"}</option>`).join("")}
            </select>
            <button type="submit" class="btn-sm secondary">标级</button>
          </form>
        </td>
      </tr>`;
    })
    .join("");

  const body = `
    ${subNav("resources")}
    <div class="kpi-grid">
      <div class="kpi"><div class="lb">总资源数</div><div class="vl">${counts?.total ?? 0}</div></div>
      <div class="kpi"><div class="lb">S 级 / 种子外链</div><div class="vl" style="color:#fde68a">${counts?.g_s ?? 0} / ${counts?.seeds ?? 0}</div></div>
      <div class="kpi"><div class="lb">冷启动可引流</div><div class="vl" style="color:#67e8f9">${counts?.traffic_cnt ?? 0}</div></div>
      <div class="kpi"><div class="lb">A 级主力</div><div class="vl" style="color:var(--accent2)">${counts?.g_a ?? 0}</div></div>
      <div class="kpi"><div class="lb">实测已上线</div><div class="vl">${counts?.live_cnt ?? 0}</div></div>
      <div class="kpi"><div class="lb">已排除（不做）</div><div class="vl" style="color:var(--muted)">${counts?.skip_cnt ?? 0}</div></div>
    </div>

    <div class="card">
      <h2>筛选总资源库</h2>
      <form class="filters" method="get" action="/backlinks/resources">
        <label>等级
          <select name="grade">
            <option value="">全部等级</option>
            ${GRADES.map((g) => `<option value="${g.value}"${grade === g.value ? " selected" : ""}>${g.label}</option>`).join("")}
          </select>
        </label>
        <label>实战状态
          <select name="status">
            <option value="">全部状态</option>
            ${PRACTICE_STATUS_OPTIONS.map((s) => `<option value="${s.value}"${status === s.value ? " selected" : ""}>${s.label}</option>`).join("")}
          </select>
        </label>
        <label>渠道类型
          <select name="type">
            <option value="">全部类型</option>
            ${RESOURCE_TYPES.map((t) => `<option value="${t.value}"${type === t.value ? " selected" : ""}>${t.label}</option>`).join("")}
          </select>
        </label>
        <label>内容载体
          <select name="carrier">
            <option value="">全部载体</option>
            ${CONTENT_CARRIERS.map((cr) => `<option value="${cr.value}"${carrier === cr.value ? " selected" : ""}>${cr.label}</option>`).join("")}
          </select>
        </label>
        <label>收费
          <select name="pricing">
            <option value="">全部</option>
            ${PRICING_OPTIONS.map((p) => `<option value="${p.value}"${pricing === p.value ? " selected" : ""}>${p.label}</option>`).join("")}
          </select>
        </label>
        <label>关键词 / 批次 / 切入点
          <input type="text" name="q" value="${escapeHtml(q)}" placeholder="域名 / 批次 / 切入点" />
        </label>
        <label style="flex-direction:row;align-items:center;gap:6px;padding-bottom:8px">
          <input type="checkbox" name="seed" value="1"${seedOnly ? " checked" : ""} /> 种子外链
        </label>
        <label style="flex-direction:row;align-items:center;gap:6px;padding-bottom:8px">
          <input type="checkbox" name="traffic" value="1"${trafficOnly ? " checked" : ""} /> 可引流
        </label>
        <button type="submit">筛选</button>
      </form>
    </div>

    <div class="card">
      ${
        rows.length === 0
          ? `<div class="empty">没有匹配的资源。去 <a href="/backlinks/import">Semrush 导入 / 收集</a> 导入第一批外链资源吧！</div>`
          : `<table>
              <thead><tr><th>平台 / 类型 / 示例页</th><th>DR / 月流量</th><th>实战状态 / 发现</th><th>已用站点</th><th>快速标等级</th></tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>`
      }
    </div>
  `;

  return c.html(layout({ title: "总资源库 · 外链工作台", active: "backlinks", body, flash: c.req.query("flash") || null }));
});

/* Quick grade update */
backlinksRoutes.post("/resources/:id/grade", async (c) => {
  const id = Number(c.req.param("id"));
  const form = await c.req.formData();
  const grade = String(form.get("grade") || "unrated") as ResourceGrade;
  const redirect = String(form.get("redirect") || "/backlinks/resources");
  const isSeed = grade === "S" ? 1 : 0;

  await c.env.DB.prepare(
    `UPDATE bl_resources SET grade = ?, is_seed = CASE WHEN ? = 1 THEN 1 ELSE is_seed END, updated_at = datetime('now') WHERE id = ?`,
  )
    .bind(grade, isSeed, id)
    .run();

  return c.redirect(flashUrl(redirect, `已标为 ${GRADE_LABELS[grade] || grade}`));
});

/* Quick skip from daily recommendations */
backlinksRoutes.post("/resources/:id/quick-skip", async (c) => {
  const id = Number(c.req.param("id"));
  const form = await c.req.formData();
  const skipReason = String(form.get("skip_reason") || "不可用").trim();
  const redirect = String(form.get("redirect") || "/backlinks");

  await c.env.DB.prepare(
    `UPDATE bl_resources
     SET practice_status = 'skip', skip_reason = ?, measured_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ?`,
  )
    .bind(skipReason, id)
    .run();

  return c.redirect(flashUrl(redirect, `已标不做：${skipReason}`));
});

/* Quick add single resource (must be registered before /resources/:id) */
backlinksRoutes.post("/resources/quick-add", async (c) => {
  const form = await c.req.formData();
  const rawUrl = String(form.get("url") || "").trim();
  const root = extractRootDomain(rawUrl);
  if (!root) return c.redirect(flashUrl("/backlinks/import", "请输入有效网址或域名"));

  const submitUrl = /^https?:\/\//i.test(rawUrl) ? rawUrl : `https://${root}`;
  const resourceType = String(form.get("resource_type") || "directory") as ResourceType;
  const contentCarrier = String(form.get("content_carrier") || "general") as ContentCarrier;
  const grade = String(form.get("grade") || "unrated") as ResourceGrade;
  const pricing = String(form.get("pricing") || "free") as PricingType;
  const citationAngle = String(form.get("citation_angle") || "").trim() || null;
  const bringsTraffic = form.get("brings_traffic") === "1" ? 1 : 0;

  await c.env.DB.prepare(
    `INSERT INTO bl_resources (root_domain, name, submit_url, resource_type, content_carrier, grade, is_seed, brings_traffic, pricing, citation_angle, source_batch)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual')
     ON CONFLICT(root_domain) DO UPDATE SET
       submit_url = COALESCE(excluded.submit_url, bl_resources.submit_url),
       content_carrier = COALESCE(excluded.content_carrier, bl_resources.content_carrier),
       brings_traffic = MAX(excluded.brings_traffic, bl_resources.brings_traffic),
       citation_angle = COALESCE(excluded.citation_angle, bl_resources.citation_angle),
       updated_at = datetime('now')`,
  )
    .bind(root, root, submitUrl, resourceType, contentCarrier, grade, grade === "S" ? 1 : 0, bringsTraffic, pricing, citationAngle)
    .run();

  return c.redirect(flashUrl("/backlinks/resources", `已入库：${root}`));
});

/* Resource detail & full editor */
backlinksRoutes.get("/resources/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const r = await c.env.DB.prepare(`SELECT * FROM bl_resources WHERE id = ?`).bind(id).first<BlResourceRow>();
  if (!r) return c.redirect(flashUrl("/backlinks/resources", "资源不存在"));

  const subs = (
    await c.env.DB.prepare(
      `SELECT s.*, p.host AS project_host, p.display_name AS project_name
       FROM bl_submissions s
       JOIN bl_projects p ON p.id = s.project_id
       WHERE s.resource_id = ?
       ORDER BY s.updated_at DESC`,
    )
      .bind(id)
      .all<BlSubmissionRow>()
  ).results || [];

  const samples = safeJsonParse<string[]>(r.sample_urls_json, []);

  const body = `
    ${subNav("resources")}
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
        <h2 style="margin:0">${gradeBadge(r.grade, r.is_seed, r.brings_traffic)} ${escapeHtml(r.root_domain)}</h2>
        <a class="btn secondary btn-sm" href="/backlinks/resources">← 返回总资源库</a>
      </div>
      ${
        samples.length
          ? `<div style="margin-bottom:14px">
              <strong style="font-size:13px">Semrush 竞品示例页：</strong>
              ${samples.map((u) => `<div class="url"><a href="${escapeHtml(u)}" target="_blank" rel="noopener">${escapeHtml(u)}</a></div>`).join("")}
            </div>`
          : ""
      }
      <form method="post" action="/backlinks/resources/${r.id}" class="stack">
        <div class="grid grid-2">
          <label>平台名称<input type="text" name="name" value="${escapeHtml(r.name || "")}" /></label>
          <label>提交入口 URL<input type="url" name="submit_url" value="${escapeHtml(r.submit_url || "")}" placeholder="https://..." /></label>
          <label>同平台多域名合并组（可选）<input type="text" name="alias_group" value="${escapeHtml(r.alias_group || "")}" placeholder="如同一个建站系统的多域名填相同组名" /></label>
          <label>来源批次<input type="text" name="source_batch" value="${escapeHtml(r.source_batch || "")}" /></label>
          <label>渠道类型
            <select name="resource_type">
              ${RESOURCE_TYPES.map((t) => `<option value="${t.value}"${r.resource_type === t.value ? " selected" : ""}>${t.label}</option>`).join("")}
            </select>
          </label>
          <label>内容载体（按资产形态细分）
            <select name="content_carrier">
              ${CONTENT_CARRIERS.map((cr) => `<option value="${cr.value}"${(r.content_carrier || "general") === cr.value ? " selected" : ""}>${cr.label}</option>`).join("")}
            </select>
          </label>
          <label>支持语言<input type="text" name="language" value="${escapeHtml(r.language)}" placeholder="en / zh / multi" /></label>
          <label>收费情况
            <select name="pricing">
              ${PRICING_OPTIONS.map((p) => `<option value="${p.value}"${r.pricing === p.value ? " selected" : ""}>${p.label}</option>`).join("")}
            </select>
          </label>
          <label>登录方式
            <select name="auth_type">
              ${AUTH_OPTIONS.map((a) => `<option value="${a.value}"${r.auth_type === a.value ? " selected" : ""}>${a.label}</option>`).join("")}
            </select>
          </label>
          <label>DR / Authority Score<input type="text" name="dr" value="${r.dr ?? ""}" placeholder="数字" /></label>
          <label>月流量（AITDK）<input type="text" name="monthly_traffic" value="${r.monthly_traffic ?? ""}" placeholder="数字，如 80000" /></label>
          <label>外链等级
            <select name="grade">
              ${GRADES.map((g) => `<option value="${g.value}"${r.grade === g.value ? " selected" : ""}>${g.label}（${g.desc}）</option>`).join("")}
            </select>
          </label>
          <label>实战状态（五级）
            <select name="practice_status">
              ${PRACTICE_STATUS_OPTIONS.map((s) => `<option value="${s.value}"${r.practice_status === s.value ? " selected" : ""}>${s.label}</option>`).join("")}
            </select>
          </label>
          <label>实测 rel<input type="text" name="measured_rel" value="${escapeHtml(r.measured_rel || "")}" placeholder="dofollow / nofollow / ugc" /></label>
          <label>不做 / 暂缓细化原因<input type="text" name="skip_reason" value="${escapeHtml(r.skip_reason || "")}" placeholder="如：仅付费、要徽章、拦服务器IP" /></label>
        </div>
        <div class="checks" style="margin:6px 0">
          <label><input type="checkbox" name="is_seed" value="1"${r.is_seed ? " checked" : ""} /> 标为「种子外链」（Google 收录快，新站优先打）</label>
          <label><input type="checkbox" name="brings_traffic" value="1"${r.brings_traffic ? " checked" : ""} /> 标为「冷启动可引流」（能带来真实访客与第一批用户）</label>
          <label><input type="checkbox" name="requires_badge" value="1"${r.requires_badge ? " checked" : ""} /> 强制要求挂徽章/互链</label>
        </div>
        <label>内容切入点 / 为什么值得被引用
          <input type="text" name="citation_angle" value="${escapeHtml(r.citation_angle || "")}" placeholder="例：发前后对比效果图 / 打包成免费 MCP 上架 / 发 15 秒 Demo 视频带官网" />
        </label>
        <label>实战发现与备注
          <textarea name="findings" rows="3" placeholder="记录审核周期、填表注意点、是否稳定等">${escapeHtml(r.findings || "")}</textarea>
        </label>
        <div class="actions">
          <button type="submit">保存更新</button>
        </div>
      </form>
    </div>

    <div class="card">
      <h2>各站点使用记录（${subs.length}）</h2>
      ${
        subs.length === 0
          ? `<div class="empty">还没有任何站点使用过该资源。</div>`
          : `<table>
              <thead><tr><th>站点</th><th>状态</th><th>目标页 / 锚文本</th><th>发布页</th><th>实测 rel / 收录</th></tr></thead>
              <tbody>
                ${subs
                  .map(
                    (s) => `<tr>
                      <td><a href="/backlinks?project_id=${s.project_id}">${escapeHtml(s.project_name || s.project_host || "")}</a></td>
                      <td>${statusPill(s.status, SUBMISSION_STATUS_LABELS)}</td>
                      <td><div class="url">${escapeHtml(s.target_url || "—")}</div><div class="muted" style="font-size:12px">${escapeHtml(ANCHOR_TYPE_LABELS[s.anchor_type] || s.anchor_type)} ${escapeHtml(s.anchor_text || "")}</div></td>
                      <td>${s.published_url ? `<a class="url" href="${escapeHtml(s.published_url)}" target="_blank" rel="noopener">${escapeHtml(s.published_url)}</a>` : "—"}</td>
                      <td>${escapeHtml(s.measured_rel || "—")} ${s.google_indexed ? `<span class="chip pill-live">已收录</span>` : ""}</td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>`
      }
    </div>
  `;

  return c.html(layout({ title: `${r.root_domain} · 外链资源`, active: "backlinks", body, flash: c.req.query("flash") || null }));
});

backlinksRoutes.post("/resources/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const form = await c.req.formData();
  const drRaw = String(form.get("dr") || "").trim();
  const trafficRaw = String(form.get("monthly_traffic") || "").trim();

  await c.env.DB.prepare(
    `UPDATE bl_resources
     SET name = ?, submit_url = ?, alias_group = ?, source_batch = ?,
         resource_type = ?, content_carrier = ?, language = ?, pricing = ?, auth_type = ?,
         dr = ?, monthly_traffic = ?, grade = ?, practice_status = ?,
         measured_rel = ?, skip_reason = ?, is_seed = ?, brings_traffic = ?, requires_badge = ?,
         citation_angle = ?, findings = ?, updated_at = datetime('now')
     WHERE id = ?`,
  )
    .bind(
      String(form.get("name") || "").trim() || null,
      String(form.get("submit_url") || "").trim() || null,
      String(form.get("alias_group") || "").trim() || null,
      String(form.get("source_batch") || "").trim() || null,
      String(form.get("resource_type") || "directory"),
      String(form.get("content_carrier") || "general"),
      String(form.get("language") || "en").trim() || "en",
      String(form.get("pricing") || "free"),
      String(form.get("auth_type") || "unknown"),
      drRaw ? Number(drRaw) : null,
      trafficRaw ? Number(trafficRaw) : null,
      String(form.get("grade") || "unrated"),
      String(form.get("practice_status") || "untested"),
      String(form.get("measured_rel") || "").trim() || null,
      String(form.get("skip_reason") || "").trim() || null,
      form.get("is_seed") === "1" ? 1 : 0,
      form.get("brings_traffic") === "1" ? 1 : 0,
      form.get("requires_badge") === "1" ? 1 : 0,
      String(form.get("citation_angle") || "").trim() || null,
      String(form.get("findings") || "").trim() || null,
      id,
    )
    .run();

  return c.redirect(flashUrl(`/backlinks/resources/${id}`, "资源信息已更新"));
});

/* ============================================================================
 * 3. SEMRUSH IMPORT & COLLECTOR: GET/POST /backlinks/import
 * ========================================================================== */
backlinksRoutes.get("/import", async (c) => {
  const body = `
    ${subNav("import")}
    <div class="card">
      <h2>Semrush CSV 批量导入 / 网址粘贴收集</h2>
      <p class="muted" style="font-size:13px;margin-bottom:12px">
        直接上传 Semrush 导出的 Backlinks 或 Referring Domains CSV（也支持直接粘贴每行一个网址）。系统会自动按<strong>根域名聚合去重</strong>、保留最多 3 条竞品示例页 URL，并跳过库里已有的根域名（仅补充更高 DR/示例页，不覆盖你的实测结论）。
      </p>
      <form method="post" action="/backlinks/import" enctype="multipart/form-data" class="stack">
        <div class="grid grid-2">
          <label>上传 Semrush CSV 文件
            <input type="file" name="csv_file" accept=".csv,.txt" />
          </label>
          <label>来源批次 / 竞品标注
            <input type="text" name="source_batch" placeholder="如：semrush-toolify-1206" />
          </label>
          <label>默认渠道类型
            <select name="default_type">
              ${RESOURCE_TYPES.map((t) => `<option value="${t.value}">${t.label}</option>`).join("")}
            </select>
          </label>
          <label>默认内容载体（会自动按域名/路径推断）
            <select name="default_carrier">
              ${CONTENT_CARRIERS.map((cr) => `<option value="${cr.value}">${cr.label}</option>`).join("")}
            </select>
          </label>
          <label>默认语言
            <input type="text" name="language" value="en" placeholder="en / zh / multi" />
          </label>
          <label>初筛门槛：最低 DR（可选，如 1 或 10）
            <input type="text" name="min_dr" placeholder="留空不过滤" />
          </label>
          <label>初筛门槛：最低月流量（可选，如 1000）
            <input type="text" name="min_traffic" placeholder="留空不过滤" />
          </label>
        </div>
        <label>或者直接粘贴 CSV 内容 / 网址列表（每行一个）
          <textarea name="raw_text" rows="8" placeholder="https://theresanaiforthat.com/ai/example/&#10;https://www.toolify.ai/tool/example"></textarea>
        </label>
        <div><button type="submit">解析并导入总资源库</button></div>
      </form>
    </div>

    <div class="card">
      <h2>单条快速收集（随手记）</h2>
      <form method="post" action="/backlinks/resources/quick-add" class="filters">
        <label>网站或提交入口 URL
          <input type="text" name="url" required placeholder="https://example.com/submit" style="min-width:240px" />
        </label>
        <label>渠道类型
          <select name="resource_type">
            ${RESOURCE_TYPES.map((t) => `<option value="${t.value}">${t.label}</option>`).join("")}
          </select>
        </label>
        <label>内容载体
          <select name="content_carrier">
            ${CONTENT_CARRIERS.map((cr) => `<option value="${cr.value}">${cr.label}</option>`).join("")}
          </select>
        </label>
        <label>初始等级
          <select name="grade">
            ${GRADES.map((g) => `<option value="${g.value}"${g.value === "unrated" ? " selected" : ""}>${g.label}</option>`).join("")}
          </select>
        </label>
        <label>收费
          <select name="pricing">
            ${PRICING_OPTIONS.map((p) => `<option value="${p.value}">${p.label}</option>`).join("")}
          </select>
        </label>
        <label>引用切入点 / 备注
          <input type="text" name="citation_angle" placeholder="例：发对比图/MCP上架/能带真实访客" />
        </label>
        <label style="flex-direction:row;align-items:center;gap:5px;padding-bottom:8px">
          <input type="checkbox" name="brings_traffic" value="1" /> 可引流
        </label>
        <button type="submit">快速入库</button>
      </form>
    </div>

    <div class="card">
      <h2>本地脚本批量回填接口（AITDK 流量 / DR）</h2>
      <p class="muted" style="font-size:13px">
        重型抓流量（如 curl 抓 AITDK）建议在本地电脑跑完后，直接 POST JSON 到 <code>/backlinks/api/import</code> 批量更新已有资源的 <code>monthly_traffic</code> 和 <code>dr</code>：
      </p>
      <pre style="background:var(--bg);padding:10px;border-radius:8px;overflow:auto;font-size:12px">curl -X POST https://githubbox.info/backlinks/api/import \\
  -H "content-type: application/json" \\
  -d '{"source_batch":"aitdk-local","items":[{"root_domain":"toolify.ai","monthly_traffic":4200000,"dr":72}]}'</pre>
    </div>
  `;

  return c.html(layout({ title: "收集导入 · 外链工作台", active: "backlinks", body, flash: c.req.query("flash") || null }));
});

backlinksRoutes.post("/import", async (c) => {
  const form = await c.req.formData();
  const file = form.get("csv_file") as unknown;
  let rawText = String(form.get("raw_text") || "");
  if (file && typeof file === "object" && "size" in file && "text" in file) {
    const f = file as { size: number; text: () => Promise<string> };
    if (f.size > 0) {
      rawText = await f.text();
    }
  }
  const sourceBatch = String(form.get("source_batch") || "").trim() || `import-${new Date().toISOString().slice(0, 10)}`;
  const defaultType = (String(form.get("default_type") || "directory") as ResourceType);
  const defaultCarrier = (String(form.get("default_carrier") || "general") as ContentCarrier);
  const language = String(form.get("language") || "en").trim() || "en";
  const minDrRaw = String(form.get("min_dr") || "").trim();
  const minTrafficRaw = String(form.get("min_traffic") || "").trim();
  const minDr = minDrRaw ? Number(minDrRaw) : null;
  const minTraffic = minTrafficRaw ? Number(minTrafficRaw) : null;

  const parsed = parseSemrushOrUrlInput(rawText, { language, defaultType, defaultCarrier });
  if (parsed.items.length === 0) {
    return c.redirect(flashUrl("/backlinks/import", "未解析出有效域名，请检查 CSV 或网址格式"));
  }

  let inserted = 0;
  let merged = 0;
  let filteredOut = 0;

  for (const item of parsed.items) {
    if (minDr != null && item.dr != null && item.dr < minDr) {
      filteredOut++;
      continue;
    }
    if (minTraffic != null && item.monthly_traffic != null && item.monthly_traffic < minTraffic) {
      filteredOut++;
      continue;
    }

    const existing = await c.env.DB.prepare(
      `SELECT id, sample_urls_json, dr, monthly_traffic FROM bl_resources WHERE root_domain = ?`,
    )
      .bind(item.root_domain)
      .first<{ id: number; sample_urls_json: string | null; dr: number | null; monthly_traffic: number | null }>();

    if (existing) {
      const oldSamples = safeJsonParse<string[]>(existing.sample_urls_json, []);
      const combined = Array.from(new Set([...oldSamples, ...item.sample_urls])).slice(0, 3);
      const nextDr = item.dr != null && (existing.dr == null || item.dr > existing.dr) ? item.dr : existing.dr;
      const nextTraffic =
        item.monthly_traffic != null && (existing.monthly_traffic == null || item.monthly_traffic > existing.monthly_traffic)
          ? item.monthly_traffic
          : existing.monthly_traffic;

      await c.env.DB.prepare(
        `UPDATE bl_resources
         SET sample_urls_json = ?, dr = ?, monthly_traffic = ?, updated_at = datetime('now')
         WHERE id = ?`,
      )
        .bind(JSON.stringify(combined), nextDr, nextTraffic, existing.id)
        .run();
      merged++;
    } else {
      await c.env.DB.prepare(
        `INSERT INTO bl_resources
         (root_domain, name, submit_url, sample_urls_json, resource_type, content_carrier, language, pricing,
          monthly_traffic, dr, measured_rel, source_batch)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          item.root_domain,
          item.name,
          item.submit_url,
          JSON.stringify(item.sample_urls),
          item.resource_type,
          item.content_carrier,
          item.language,
          item.pricing,
          item.monthly_traffic,
          item.dr,
          item.measured_rel,
          sourceBatch,
        )
        .run();
      inserted++;
    }
  }

  return c.redirect(
    flashUrl(
      "/backlinks/resources",
      `导入完成（${parsed.format}）：共解析 ${parsed.totalRows} 行 → 聚合 ${parsed.items.length} 个根域名 → 新增 ${inserted} 条，合并已有 ${merged} 条${filteredOut ? `，低于门槛过滤 ${filteredOut} 条` : ""}`,
    ),
  );
});

/* JSON API for local script enrichment (AITDK traffic / DR / batch import) */
backlinksRoutes.post("/api/import", async (c) => {
  const payload = await c.req.json<{
    source_batch?: string;
    items?: Array<{
      root_domain?: string;
      url?: string;
      name?: string;
      submit_url?: string;
      monthly_traffic?: number;
      dr?: number;
      resource_type?: ResourceType;
      pricing?: PricingType;
      language?: string;
    }>;
  }>();

  const items = payload.items || [];
  const batch = payload.source_batch || `api-${new Date().toISOString().slice(0, 10)}`;
  let inserted = 0;
  let updated = 0;

  for (const it of items) {
    const root = extractRootDomain(it.root_domain || it.url || "");
    if (!root) continue;
    const existing = await c.env.DB.prepare(`SELECT id FROM bl_resources WHERE root_domain = ?`)
      .bind(root)
      .first<{ id: number }>();

    if (existing) {
      await c.env.DB.prepare(
        `UPDATE bl_resources
         SET monthly_traffic = COALESCE(?, monthly_traffic),
             dr = COALESCE(?, dr),
             submit_url = COALESCE(?, submit_url),
             updated_at = datetime('now')
         WHERE id = ?`,
      )
        .bind(it.monthly_traffic ?? null, it.dr ?? null, it.submit_url ?? null, existing.id)
        .run();
      updated++;
    } else {
      await c.env.DB.prepare(
        `INSERT INTO bl_resources (root_domain, name, submit_url, resource_type, language, pricing, monthly_traffic, dr, source_batch)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
        .bind(
          root,
          it.name || root,
          it.submit_url || null,
          it.resource_type || "directory",
          it.language || "en",
          it.pricing || "free",
          it.monthly_traffic ?? null,
          it.dr ?? null,
          batch,
        )
        .run();
      inserted++;
    }
  }

  return c.json({ ok: true, inserted, updated });
});

/* ============================================================================
 * AGENT APIS:
 *   POST /backlinks/api/log   - real-time log as other agents submit/skip
 *   GET  /backlinks/api/next  - fetch site profile, pinned rules & unused targets
 * ========================================================================== */
interface AgentLogItem {
  site?: string;
  platform?: string;
  platform_url?: string;
  root_domain?: string;
  submit_url?: string;
  status?: SubmissionStatus;
  target_url?: string;
  anchor_type?: AnchorType;
  anchor_text?: string;
  published_url?: string;
  resource_type?: ResourceType;
  content_carrier?: ContentCarrier;
  language?: string;
  pricing?: PricingType;
  auth_type?: string;
  grade?: ResourceGrade;
  is_seed?: boolean | number;
  brings_traffic?: boolean | number;
  requires_badge?: boolean | number;
  dr?: number;
  monthly_traffic?: number;
  citation_angle?: string;
  skip_reason?: string;
  findings?: string;
  account_note?: string;
  notes?: string;
  google_indexed?: boolean | number;
  submitted_at?: string;
  indexed_at?: string;
  verify?: boolean;
  source_batch?: string;
}

backlinksRoutes.post("/api/log", async (c) => {
  const db = c.env.DB;
  let body: AgentLogItem | { items?: AgentLogItem[] };
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, error: "Invalid JSON body" }, 400);
  }

  const items: AgentLogItem[] = Array.isArray((body as { items?: AgentLogItem[] }).items)
    ? (body as { items: AgentLogItem[] }).items
    : [body as AgentLogItem];

  const validStatuses = new Set<string>(["draft", "pending_review", "live", "todo_retry", "paused", "skip"]);
  const validAnchors = new Set<string>(["naked", "brand", "partial", "generic", "exact", "website_field", "image"]);
  const validGrades = new Set<string>(["S", "A", "B", "C", "unrated"]);

  const results: Array<Record<string, unknown>> = [];

  for (const it of items) {
    const rawSite = (it.site || "").trim();
    const siteHost = extractRootDomain(rawSite) || rawSite.toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0];
    const rawPlatform = (it.platform_url || it.platform || it.submit_url || it.root_domain || it.published_url || "").trim();
    const rootDomain = extractRootDomain(rawPlatform);

    if (!siteHost || !rootDomain) {
      results.push({ ok: false, error: "Missing valid site or platform/root_domain", input: { site: it.site, platform: rawPlatform } });
      continue;
    }

    // 1. Find or auto-create project
    let project = await db
      .prepare(`SELECT id, host FROM bl_projects WHERE host = ?`)
      .bind(siteHost)
      .first<{ id: number; host: string }>();

    if (!project) {
      const defaultTargets: TargetPageItem[] = [{ url: `https://${siteHost}/`, label: "首页", kind: "home" }];
      await db
        .prepare(
          `INSERT OR IGNORE INTO bl_projects (host, display_name, register_email, target_pages_json)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(siteHost, siteHost, `hi@${siteHost}`, JSON.stringify(defaultTargets))
        .run();
      project = await db
        .prepare(`SELECT id, host FROM bl_projects WHERE host = ?`)
        .bind(siteHost)
        .first<{ id: number; host: string }>();
    }
    if (!project) {
      results.push({ ok: false, error: `Failed to resolve project ${siteHost}` });
      continue;
    }

    // 2. Find or auto-create resource
    const status: SubmissionStatus = validStatuses.has(it.status || "") ? (it.status as SubmissionStatus) : "pending_review";
    const submitUrl =
      it.submit_url ||
      (it.platform_url && /^https?:\/\//i.test(it.platform_url) ? it.platform_url : null) ||
      (it.platform && /^https?:\/\//i.test(it.platform) ? it.platform : null);
    const urlsForInfer = [submitUrl, it.published_url].filter((u): u is string => Boolean(u));
    const inferredType = it.resource_type || inferResourceType(urlsForInfer, "directory");
    const inferredCarrier = it.content_carrier || inferContentCarrier(rootDomain, urlsForInfer, "general");
    const grade = validGrades.has(it.grade || "") ? (it.grade as ResourceGrade) : undefined;
    const isSeed = it.is_seed ? 1 : grade === "S" ? 1 : 0;
    const bringsTraffic = it.brings_traffic ? 1 : 0;
    const requiresBadge = it.requires_badge ? 1 : 0;
    const skipReason = (it.skip_reason || (status === "skip" ? it.notes : "") || "").trim() || null;

    let resource = await db
      .prepare(`SELECT id FROM bl_resources WHERE root_domain = ?`)
      .bind(rootDomain)
      .first<{ id: number }>();

    if (!resource) {
      await db
        .prepare(
          `INSERT INTO bl_resources
           (root_domain, name, submit_url, resource_type, content_carrier, language, pricing, auth_type,
            monthly_traffic, dr, grade, is_seed, brings_traffic, requires_badge, source_batch,
            skip_reason, citation_angle, findings)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          rootDomain,
          rootDomain,
          submitUrl,
          inferredType,
          inferredCarrier,
          it.language || "en",
          it.pricing || "free",
          it.auth_type || "unknown",
          it.monthly_traffic ?? null,
          it.dr ?? null,
          grade || "unrated",
          isSeed,
          bringsTraffic,
          requiresBadge,
          it.source_batch || "agent-log",
          skipReason,
          it.citation_angle?.trim() || null,
          it.findings?.trim() || null,
        )
        .run();
      resource = await db
        .prepare(`SELECT id FROM bl_resources WHERE root_domain = ?`)
        .bind(rootDomain)
        .first<{ id: number }>();
    } else {
      await db
        .prepare(
          `UPDATE bl_resources
           SET submit_url = COALESCE(?, submit_url),
               resource_type = COALESCE(?, resource_type),
               content_carrier = COALESCE(?, content_carrier),
               pricing = COALESCE(?, pricing),
               auth_type = COALESCE(?, auth_type),
               monthly_traffic = COALESCE(?, monthly_traffic),
               dr = COALESCE(?, dr),
               grade = COALESCE(?, grade),
               is_seed = CASE WHEN ? = 1 THEN 1 ELSE is_seed END,
               brings_traffic = CASE WHEN ? = 1 THEN 1 ELSE brings_traffic END,
               requires_badge = CASE WHEN ? = 1 THEN 1 ELSE requires_badge END,
               skip_reason = COALESCE(?, skip_reason),
               citation_angle = COALESCE(?, citation_angle),
               findings = COALESCE(?, findings),
               updated_at = datetime('now')
           WHERE id = ?`,
        )
        .bind(
          submitUrl,
          it.resource_type ?? null,
          it.content_carrier ?? null,
          it.pricing ?? null,
          it.auth_type ?? null,
          it.monthly_traffic ?? null,
          it.dr ?? null,
          grade ?? null,
          isSeed,
          bringsTraffic,
          requiresBadge,
          skipReason,
          it.citation_angle?.trim() || null,
          it.findings?.trim() || null,
          resource.id,
        )
        .run();
    }

    if (!resource) {
      results.push({ ok: false, error: `Failed to resolve resource ${rootDomain}` });
      continue;
    }

    // 3. Upsert submission
    const anchorType: AnchorType = validAnchors.has(it.anchor_type || "")
      ? (it.anchor_type as AnchorType)
      : "naked";
    const googleIndexed = it.google_indexed ? 1 : 0;
    const submittedAt =
      it.submitted_at?.trim() ||
      (status === "live" || status === "pending_review" ? new Date().toISOString() : null);
    const indexedAt = googleIndexed ? (it.indexed_at?.trim() || new Date().toISOString()) : null;

    await db
      .prepare(
        `INSERT INTO bl_submissions
         (project_id, resource_id, status, target_url, anchor_type, anchor_text,
          published_url, google_indexed, indexed_at, account_note, notes, submitted_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id, resource_id) DO UPDATE SET
           status = excluded.status,
           target_url = COALESCE(excluded.target_url, bl_submissions.target_url),
           anchor_type = excluded.anchor_type,
           anchor_text = COALESCE(excluded.anchor_text, bl_submissions.anchor_text),
           published_url = COALESCE(excluded.published_url, bl_submissions.published_url),
           google_indexed = MAX(excluded.google_indexed, bl_submissions.google_indexed),
           indexed_at = COALESCE(bl_submissions.indexed_at, excluded.indexed_at),
           account_note = COALESCE(excluded.account_note, bl_submissions.account_note),
           notes = COALESCE(excluded.notes, bl_submissions.notes),
           submitted_at = COALESCE(bl_submissions.submitted_at, excluded.submitted_at),
           updated_at = datetime('now')`,
      )
      .bind(
        project.id,
        resource.id,
        status,
        it.target_url?.trim() || null,
        anchorType,
        it.anchor_text?.trim() || null,
        it.published_url?.trim() || null,
        googleIndexed,
        indexedAt,
        it.account_note?.trim() || null,
        it.notes?.trim() || null,
        submittedAt,
      )
      .run();

    const subRow = await db
      .prepare(`SELECT id, status, published_url FROM bl_submissions WHERE project_id = ? AND resource_id = ?`)
      .bind(project.id, resource.id)
      .first<{ id: number; status: string; published_url: string | null }>();

    // 4. Optional live link verification
    let verified: Record<string, unknown> | null = null;
    if (it.verify && subRow?.published_url) {
      const v = await verifyPublishedLink(subRow.published_url, project.host, c.env.USER_AGENT);
      await db
        .prepare(
          `UPDATE bl_submissions
           SET http_status = ?, link_found = ?, measured_rel = COALESCE(?, measured_rel),
               has_utm_or_ref = ?, last_checked_at = datetime('now'),
               status = CASE WHEN ? = 1 THEN 'live' ELSE status END,
               updated_at = datetime('now')
           WHERE id = ?`,
        )
        .bind(v.httpStatus, v.linkFound ? 1 : 0, v.measuredRel, v.hasUtmOrRef ? 1 : 0, v.linkFound ? 1 : 0, subRow.id)
        .run();
      verified = {
        httpStatus: v.httpStatus,
        linkFound: v.linkFound,
        measuredRel: v.measuredRel,
        hasUtmOrRef: v.hasUtmOrRef,
        error: v.error,
      };
    }

    // 5. Roll up to master bl_resources
    await syncResourceRollup(db, resource.id);

    results.push({
      ok: true,
      site: project.host,
      root_domain: rootDomain,
      project_id: project.id,
      resource_id: resource.id,
      submission_id: subRow?.id ?? null,
      status: verified?.linkFound ? "live" : status,
      verified,
    });
  }

  return c.json({
    ok: true,
    logged: results.filter((r) => r.ok).length,
    results,
  });
});

backlinksRoutes.get("/api/next", async (c) => {
  const db = c.env.DB;
  const rawSite = (c.req.query("site") || "").trim();
  const siteHost = extractRootDomain(rawSite) || rawSite.toLowerCase().replace(/^https?:\/\//, "").split(/[/?#]/)[0];
  const limit = Math.min(50, Math.max(1, Number(c.req.query("limit") || 10)));
  const carrier = (c.req.query("carrier") || "").trim();
  const type = (c.req.query("type") || "").trim();
  const trafficOnly = c.req.query("traffic") === "1";
  const seedOnly = c.req.query("seed") === "1";

  const project = siteHost
    ? await db.prepare(`SELECT * FROM bl_projects WHERE host = ?`).bind(siteHost).first<BlProjectRow>()
    : null;

  const where: string[] = [`r.practice_status != 'skip'`];
  const params: unknown[] = [];
  if (project) {
    where.push(`NOT EXISTS (SELECT 1 FROM bl_submissions s WHERE s.project_id = ? AND s.resource_id = r.id)`);
    params.push(project.id);
  }
  if (carrier) {
    where.push(`r.content_carrier = ?`);
    params.push(carrier);
  }
  if (type) {
    where.push(`r.resource_type = ?`);
    params.push(type);
  }
  if (trafficOnly) where.push(`r.brings_traffic = 1`);
  if (seedOnly) where.push(`r.is_seed = 1`);

  params.push(limit);

  const candidates = (
    await db
      .prepare(
        `SELECT id, root_domain, name, submit_url, sample_urls_json, resource_type, content_carrier,
                language, pricing, auth_type, monthly_traffic, dr, grade, is_seed, brings_traffic,
                practice_status, measured_rel, citation_angle, findings
         FROM bl_resources r
         WHERE ${where.join(" AND ")}
         ORDER BY
           r.is_seed DESC,
           r.brings_traffic DESC,
           CASE r.grade WHEN 'S' THEN 1 WHEN 'A' THEN 2 WHEN 'B' THEN 3 WHEN 'unrated' THEN 4 ELSE 5 END ASC,
           COALESCE(r.dr, -1) DESC,
           COALESCE(r.monthly_traffic, -1) DESC
         LIMIT ?`,
      )
      .bind(...params)
      .all<BlResourceRow>()
  ).results || [];

  const pinnedRules = (
    await db
      .prepare(`SELECT id, title, rule_summary, conclusions FROM bl_reviews WHERE is_pinned_rule = 1 ORDER BY updated_at DESC LIMIT 10`)
      .all<BlReviewRow>()
  ).results || [];

  return c.json({
    ok: true,
    site: siteHost || null,
    project: project
      ? {
          id: project.id,
          host: project.host,
          display_name: project.display_name,
          founder_name: project.founder_name,
          register_email: project.register_email,
          tagline: project.tagline,
          short_desc: project.short_desc,
          target_pages: safeJsonParse<TargetPageItem[]>(project.target_pages_json, []),
        }
      : null,
    pinned_rules: pinnedRules.map((r) => r.rule_summary || r.conclusions || r.title),
    candidates: candidates.map((r) => ({
      ...r,
      sample_urls: safeJsonParse<string[]>(r.sample_urls_json, []),
    })),
  });
});

/* JSON export/query for local enrichment scripts (e.g. AITDK traffic enricher) */
backlinksRoutes.get("/api/resources", async (c) => {
  const db = c.env.DB;
  const missingTraffic = c.req.query("missing_traffic") === "1";
  const missingDr = c.req.query("missing_dr") === "1";
  const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") || 200)));

  const where: string[] = [`practice_status != 'skip'`];
  if (missingTraffic) where.push(`monthly_traffic IS NULL`);
  if (missingDr) where.push(`dr IS NULL`);

  const rows = (
    await db
      .prepare(
        `SELECT id, root_domain, name, submit_url, resource_type, content_carrier, language,
                pricing, monthly_traffic, dr, grade, is_seed, brings_traffic, practice_status,
                measured_rel, source_batch, updated_at
         FROM bl_resources
         WHERE ${where.join(" AND ")}
         ORDER BY is_seed DESC, id DESC
         LIMIT ?`,
      )
      .bind(limit)
      .all<BlResourceRow>()
  ).results || [];

  return c.json({ ok: true, count: rows.length, items: rows });
});

/* Full audit snapshot for local scripts/audit-and-grade.mjs */
backlinksRoutes.get("/api/audit-data", async (c) => {
  const db = c.env.DB;
  const projects = (await db.prepare(`SELECT id, host, display_name, metrics_site_id FROM bl_projects ORDER BY id ASC`).all<BlProjectRow>()).results || [];
  const resources = (
    await db
      .prepare(
        `SELECT id, root_domain, name, submit_url, resource_type, content_carrier, language,
                pricing, auth_type, monthly_traffic, dr, grade, is_seed, brings_traffic,
                requires_badge, practice_status, measured_rel, measured_at, avg_index_days,
                skip_reason, findings, created_at, updated_at
         FROM bl_resources
         ORDER BY id DESC LIMIT 1000`,
      )
      .all<BlResourceRow>()
  ).results || [];
  const submissions = (
    await db
      .prepare(
        `SELECT s.*, p.host AS project_host, p.display_name AS project_name,
                r.root_domain, r.grade, r.is_seed, r.brings_traffic, r.monthly_traffic, r.dr
         FROM bl_submissions s
         JOIN bl_projects p ON p.id = s.project_id
         JOIN bl_resources r ON r.id = s.resource_id
         ORDER BY s.updated_at DESC LIMIT 1000`,
      )
      .all<BlSubmissionRow>()
  ).results || [];

  return c.json({ ok: true, projects, resources, submissions });
});

/* Apply batch audit & grading updates from scripts/audit-and-grade.mjs */
backlinksRoutes.post("/api/audit-apply", async (c) => {
  const db = c.env.DB;
  const payload = await c.req.json<{
    submissions?: Array<{
      id: number;
      resource_id: number;
      status?: SubmissionStatus;
      http_status?: number | null;
      link_found?: number | null;
      measured_rel?: string | null;
      has_utm_or_ref?: number;
      google_indexed?: number;
      indexed_at?: string | null;
    }>;
    resources?: Array<{
      id: number;
      grade?: ResourceGrade;
      is_seed?: number;
      practice_status?: string;
      skip_reason?: string | null;
      monthly_traffic?: number | null;
      findings?: string | null;
    }>;
  }>();

  const touchedResourceIds = new Set<number>();
  let updatedSubs = 0;
  let updatedRes = 0;

  for (const s of payload.submissions || []) {
    await db
      .prepare(
        `UPDATE bl_submissions
         SET status = COALESCE(?, status),
             http_status = COALESCE(?, http_status),
             link_found = COALESCE(?, link_found),
             measured_rel = COALESCE(?, measured_rel),
             has_utm_or_ref = COALESCE(?, has_utm_or_ref),
             google_indexed = COALESCE(?, google_indexed),
             indexed_at = COALESCE(indexed_at, ?),
             last_checked_at = datetime('now'),
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(
        s.status ?? null,
        s.http_status ?? null,
        s.link_found ?? null,
        s.measured_rel ?? null,
        s.has_utm_or_ref ?? null,
        s.google_indexed ?? null,
        s.indexed_at ?? null,
        s.id,
      )
      .run();
    touchedResourceIds.add(s.resource_id);
    updatedSubs++;
  }

  for (const r of payload.resources || []) {
    await db
      .prepare(
        `UPDATE bl_resources
         SET grade = COALESCE(?, grade),
             is_seed = COALESCE(?, is_seed),
             practice_status = COALESCE(?, practice_status),
             skip_reason = COALESCE(?, skip_reason),
             monthly_traffic = COALESCE(?, monthly_traffic),
             findings = COALESCE(?, findings),
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(
        r.grade ?? null,
        r.is_seed ?? null,
        r.practice_status ?? null,
        r.skip_reason ?? null,
        r.monthly_traffic ?? null,
        r.findings ?? null,
        r.id,
      )
      .run();
    updatedRes++;
  }

  for (const rid of touchedResourceIds) {
    await syncResourceRollup(db, rid);
  }

  return c.json({ ok: true, updatedSubs, updatedRes, rolledUpResources: touchedResourceIds.size });
});

/* Batch verify up to 10 live submissions in one click (safe within CF Worker subrequest limits) */
backlinksRoutes.post("/submissions/batch-verify", async (c) => {
  const db = c.env.DB;
  const form = await c.req.formData();
  const redirect = String(form.get("redirect") || "/backlinks/reviews");
  const limit = Math.min(10, Math.max(1, Number(form.get("limit") || 10)));

  const rows = (
    await db
      .prepare(
        `SELECT s.id, s.resource_id, s.published_url, p.host
         FROM bl_submissions s
         JOIN bl_projects p ON p.id = s.project_id
         WHERE s.status IN ('live', 'pending_review')
           AND s.published_url IS NOT NULL
           AND s.published_url != ''
         ORDER BY COALESCE(s.last_checked_at, '1970-01-01') ASC
         LIMIT ?`,
      )
      .bind(limit)
      .all<{ id: number; resource_id: number; published_url: string; host: string }>()
  ).results || [];

  let foundCnt = 0;
  let checkedCnt = 0;
  for (const row of rows) {
    const res = await verifyPublishedLink(row.published_url, row.host, c.env.USER_AGENT);
    checkedCnt++;
    if (res.linkFound) foundCnt++;
    await db
      .prepare(
        `UPDATE bl_submissions
         SET http_status = ?, link_found = ?, measured_rel = COALESCE(?, measured_rel),
             has_utm_or_ref = ?, last_checked_at = datetime('now'),
             status = CASE WHEN ? = 1 THEN 'live' ELSE status END,
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .bind(
        res.httpStatus,
        res.linkFound ? 1 : 0,
        res.measuredRel,
        res.hasUtmOrRef ? 1 : 0,
        res.linkFound ? 1 : 0,
        row.id,
      )
      .run();
    await syncResourceRollup(db, row.resource_id);
  }

  return c.redirect(
    flashUrl(redirect, `批量核对完成：共核对 ${checkedCnt} 条，其中 ${foundCnt} 条确认链接在页内`),
  );
});

/* ============================================================================
 * 4. SITE PROFILES: GET /backlinks/projects & /backlinks/projects/:id
 * ========================================================================== */
backlinksRoutes.get("/projects", async (c) => {
  const db = c.env.DB;
  const projects = await getAllProjects(db);
  const statsRes = await db
    .prepare(
      `SELECT project_id,
              SUM(CASE WHEN status = 'live' THEN 1 ELSE 0 END) AS live_cnt,
              SUM(CASE WHEN status = 'pending_review' THEN 1 ELSE 0 END) AS pending_cnt,
              SUM(CASE WHEN google_indexed = 1 THEN 1 ELSE 0 END) AS indexed_cnt
       FROM bl_submissions
       GROUP BY project_id`,
    )
    .all<{ project_id: number; live_cnt: number; pending_cnt: number; indexed_cnt: number }>();

  const statMap = new Map((statsRes.results || []).map((s) => [s.project_id, s]));

  const rowsHtml = projects
    .map((p) => {
      const st = statMap.get(p.id);
      const tps = safeJsonParse<TargetPageItem[]>(p.target_pages_json, []);
      return `<tr>
        <td>
          <strong><a href="/backlinks/projects/${p.id}">${escapeHtml(p.display_name)}</a></strong>
          <div class="url">${escapeHtml(p.host)}</div>
        </td>
        <td>${escapeHtml(p.founder_name || "未填")} / <span class="muted">${escapeHtml(p.register_email || "未填")}</span></td>
        <td>${tps.length} 个目标页</td>
        <td>上线 <strong>${st?.live_cnt ?? 0}</strong> · 收录 <strong style="color:#fde68a">${st?.indexed_cnt ?? 0}</strong> · 审核 ${st?.pending_cnt ?? 0}</td>
        <td>
          <div class="actions">
            <a class="btn btn-sm" href="/backlinks?project_id=${p.id}">去发外链</a>
            <a class="btn secondary btn-sm" href="/backlinks/projects/${p.id}">编辑资料卡</a>
          </div>
        </td>
      </tr>`;
    })
    .join("");

  const body = `
    ${subNav("projects")}
    <div class="card">
      <h2>我的站点外链档案（${projects.length}）</h2>
      <p class="muted" style="font-size:13px;margin-bottom:12px">已自动同步你数据看板里的站点；每个站固定一个创始人身份和 @域名 注册邮箱，发外链时一键复制。</p>
      <table>
        <thead><tr><th>站点</th><th>创始人 / 注册邮箱</th><th>目标页</th><th>外链进度</th><th>操作</th></tr></thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>

    <div class="card">
      <h2>新增站点档案</h2>
      <form method="post" action="/backlinks/projects/add" class="filters">
        <label>站点域名<input type="text" name="host" required placeholder="example.com" /></label>
        <label>站点名称<input type="text" name="display_name" required placeholder="My Product" /></label>
        <label>创始人名<input type="text" name="founder_name" placeholder="如：Alex Chen" /></label>
        <label>注册邮箱<input type="text" name="register_email" placeholder="hi@example.com" /></label>
        <button type="submit">创建档案</button>
      </form>
    </div>
  `;

  return c.html(layout({ title: "站点档案 · 外链工作台", active: "backlinks", body, flash: c.req.query("flash") || null }));
});

backlinksRoutes.post("/projects/add", async (c) => {
  const form = await c.req.formData();
  const host = extractRootDomain(String(form.get("host") || "")) || String(form.get("host") || "").trim().toLowerCase();
  const displayName = String(form.get("display_name") || "").trim() || host;
  const founderName = String(form.get("founder_name") || "").trim() || null;
  const registerEmail = String(form.get("register_email") || "").trim() || `hi@${host}`;
  if (!host) return c.redirect(flashUrl("/backlinks/projects", "请输入有效域名"));

  const defaultTargets: TargetPageItem[] = [{ url: `https://${host}/`, label: "首页", kind: "home" }];
  await c.env.DB.prepare(
    `INSERT OR IGNORE INTO bl_projects (host, display_name, founder_name, register_email, target_pages_json)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(host, displayName, founderName, registerEmail, JSON.stringify(defaultTargets))
    .run();

  return c.redirect(flashUrl("/backlinks/projects", `已创建站点档案：${host}`));
});

backlinksRoutes.get("/projects/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const p = await c.env.DB.prepare(`SELECT * FROM bl_projects WHERE id = ?`).bind(id).first<BlProjectRow>();
  if (!p) return c.redirect(flashUrl("/backlinks/projects", "站点不存在"));

  const targets = safeJsonParse<TargetPageItem[]>(p.target_pages_json, []);
  const targetsText = targets.map((t) => `${t.url} | ${t.label} | ${t.kind}`).join("\n");

  const body = `
    ${subNav("projects", p.id)}
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
        <h2 style="margin:0">编辑资料卡：${escapeHtml(p.display_name)} (${escapeHtml(p.host)})</h2>
        <div class="actions">
          <form method="post" action="/backlinks/projects/${p.id}/check-targets" style="display:inline">
            <button type="submit" class="btn-sm secondary">一键检测目标页 200</button>
          </form>
          <a class="btn btn-sm" href="/backlinks?project_id=${p.id}">去发外链</a>
        </div>
      </div>

      <form method="post" action="/backlinks/projects/${p.id}" class="stack">
        <div class="grid grid-2">
          <label>站点名称<input type="text" name="display_name" value="${escapeHtml(p.display_name)}" required /></label>
          <label>专用注册邮箱（@站点域名）<input type="text" name="register_email" value="${escapeHtml(p.register_email || "")}" /></label>
          <label>固定创始人名（真人名）<input type="text" name="founder_name" value="${escapeHtml(p.founder_name || "")}" placeholder="如：Claire Lin" /></label>
          <label>Logo URL<input type="url" name="logo_url" value="${escapeHtml(p.logo_url || "")}" /></label>
          <label>一句话定位（Tagline）<input type="text" name="tagline" value="${escapeHtml(p.tagline || "")}" /></label>
          <label>常用分类/标签<input type="text" name="categories" value="${escapeHtml(p.categories || "")}" placeholder="AI, Productivity, SaaS" /></label>
        </div>
        <label>创始人简介<textarea name="founder_bio" rows="2">${escapeHtml(p.founder_bio || "")}</textarea></label>
        <label>短简介（导航站用）<textarea name="short_desc" rows="2">${escapeHtml(p.short_desc || "")}</textarea></label>
        <label>长简介（目录/文章用）<textarea name="long_desc" rows="4">${escapeHtml(p.long_desc || "")}</textarea></label>
        <label>目标页清单（每行一条：<code>URL | 标签 | home或feature</code>）
          <textarea name="target_pages_text" rows="5">${escapeHtml(targetsText)}</textarea>
        </label>
        ${
          targets.some((t) => t.http_status != null)
            ? `<div style="font-size:12px" class="muted">最近目标页检测：${targets
                .map((t) => `${escapeHtml(t.label)}: HTTP ${t.http_status ?? "失败"}`)
                .join(" · ")}</div>`
            : ""
        }
        <div><button type="submit">保存资料卡</button></div>
      </form>
    </div>
  `;

  return c.html(layout({ title: `${p.display_name} · 站点档案`, active: "backlinks", body, flash: c.req.query("flash") || null }));
});

backlinksRoutes.post("/projects/:id", async (c) => {
  const id = Number(c.req.param("id"));
  const form = await c.req.formData();
  const rawTargets = String(form.get("target_pages_text") || "");
  const targets: TargetPageItem[] = rawTargets
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line): TargetPageItem => {
      const [url, label, kind] = line.split("|").map((s) => s.trim());
      return {
        url,
        label: label || url,
        kind: kind === "home" ? "home" : "feature",
      };
    })
    .filter((t) => /^https?:\/\//i.test(t.url));

  await c.env.DB.prepare(
    `UPDATE bl_projects
     SET display_name = ?, register_email = ?, founder_name = ?, founder_bio = ?,
         logo_url = ?, tagline = ?, categories = ?, short_desc = ?, long_desc = ?,
         target_pages_json = ?, updated_at = datetime('now')
     WHERE id = ?`,
  )
    .bind(
      String(form.get("display_name") || "").trim(),
      String(form.get("register_email") || "").trim() || null,
      String(form.get("founder_name") || "").trim() || null,
      String(form.get("founder_bio") || "").trim() || null,
      String(form.get("logo_url") || "").trim() || null,
      String(form.get("tagline") || "").trim() || null,
      String(form.get("categories") || "").trim() || null,
      String(form.get("short_desc") || "").trim() || null,
      String(form.get("long_desc") || "").trim() || null,
      JSON.stringify(targets),
      id,
    )
    .run();

  return c.redirect(flashUrl(`/backlinks/projects/${id}`, "站点资料卡已保存"));
});

backlinksRoutes.post("/projects/:id/check-targets", async (c) => {
  const id = Number(c.req.param("id"));
  const p = await c.env.DB.prepare(`SELECT target_pages_json FROM bl_projects WHERE id = ?`)
    .bind(id)
    .first<{ target_pages_json: string | null }>();
  if (!p) return c.redirect(flashUrl("/backlinks/projects", "站点不存在"));

  const targets = safeJsonParse<TargetPageItem[]>(p.target_pages_json, []);
  const now = new Date().toISOString();
  let okCount = 0;
  for (const t of targets) {
    const code = await checkUrlHttpStatus(t.url, c.env.USER_AGENT);
    t.http_status = code;
    t.checked_at = now;
    if (code === 200) okCount++;
  }
  await c.env.DB.prepare(`UPDATE bl_projects SET target_pages_json = ?, updated_at = datetime('now') WHERE id = ?`)
    .bind(JSON.stringify(targets), id)
    .run();

  return c.redirect(flashUrl(`/backlinks/projects/${id}`, `检测完成：${okCount}/${targets.length} 个目标页返回 200`));
});

/* ============================================================================
 * 5. REVIEWS, INSIGHTS & INSPECTION QUEUE: GET/POST /backlinks/reviews
 * ========================================================================== */
backlinksRoutes.get("/reviews", async (c) => {
  const db = c.env.DB;
  const projects = await getAllProjects(db);
  const reqProjectId = Number(c.req.query("project_id") || 0);
  const currentProject = projects.find((p) => p.id === reqProjectId) || projects[0] || null;

  // Inspection queues across all projects (or selected project)
  const unindexedLive = (
    await db
      .prepare(
        `SELECT s.*, r.root_domain, r.grade, r.is_seed, p.display_name AS project_name, p.host AS project_host
         FROM bl_submissions s
         JOIN bl_resources r ON r.id = s.resource_id
         JOIN bl_projects p ON p.id = s.project_id
         WHERE s.status = 'live' AND s.google_indexed = 0
         ORDER BY s.updated_at ASC LIMIT 25`,
      )
      .all<BlSubmissionRow>()
  ).results || [];

  const pendingReview = (
    await db
      .prepare(
        `SELECT s.*, r.root_domain, r.grade, p.display_name AS project_name
         FROM bl_submissions s
         JOIN bl_resources r ON r.id = s.resource_id
         JOIN bl_projects p ON p.id = s.project_id
         WHERE s.status IN ('pending_review', 'paused', 'todo_retry')
         ORDER BY s.updated_at ASC LIMIT 25`,
      )
      .all<BlSubmissionRow>()
  ).results || [];

  const health = currentProject
    ? await getProjectHealthStats(db, currentProject.id, currentProject.metrics_site_id)
    : null;

  const reviews = (
    await db
      .prepare(
        `SELECT rv.*, p.display_name AS project_name, p.host AS project_host
         FROM bl_reviews rv
         LEFT JOIN bl_projects p ON p.id = rv.project_id
         ORDER BY rv.is_pinned_rule DESC, rv.created_at DESC
         LIMIT 50`,
      )
      .all<BlReviewRow>()
  ).results || [];

  const anchorBarsHtml = health
    ? health.anchorDist
        .map((a) => {
          const band = a.targetMin != null && a.targetMax != null ? `目标 ${a.targetMin}-${a.targetMax}%` : "辅助";
          return `<div class="bar-line">
            <div>${escapeHtml(a.label)}</div>
            <div class="bar-bg"><div class="bar-fg ${a.status}" style="width:${Math.min(100, a.pct)}%"></div></div>
            <div class="muted">${a.count} 条 (${a.pct}%) · ${band}</div>
          </div>`;
        })
        .join("")
    : "";

  const body = `
    ${subNav("reviews", currentProject?.id)}

    <div class="card">
      <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-bottom:12px">
        <h2 style="margin:0">单站健康体检与 GSC 联动</h2>
        <div class="actions">
          <form method="post" action="/backlinks/submissions/batch-verify" style="display:inline">
            <input type="hidden" name="limit" value="10" />
            <input type="hidden" name="redirect" value="/backlinks/reviews${currentProject ? `?project_id=${currentProject.id}` : ""}" />
            <button type="submit" class="btn-sm secondary">一键批量核对最久未查的 10 条上线链接</button>
          </form>
          <form method="get" action="/backlinks/reviews" class="filters">
            <select name="project_id" onchange="this.form.submit()">
              ${projects.map((p) => `<option value="${p.id}"${p.id === currentProject?.id ? " selected" : ""}>${escapeHtml(p.display_name)} (${escapeHtml(p.host)})</option>`).join("")}
            </select>
          </form>
        </div>
      </div>
      ${
        health && currentProject
          ? `<div class="kpi-grid">
              <div class="kpi"><div class="lb">有效外链总数</div><div class="vl">${health.totalActive}</div></div>
              <div class="kpi"><div class="lb">已上线 / 收录</div><div class="vl">${health.liveCount} / <span style="color:#fde68a">${health.indexedCount}</span></div></div>
              <div class="kpi"><div class="lb">实测 Dofollow</div><div class="vl">${health.dofollowCount}</div></div>
              <div class="kpi"><div class="lb">冷启动引流渠道</div><div class="vl" style="color:#67e8f9">${health.trafficChannelCount}</div></div>
              <div class="kpi"><div class="lb">GSC 28天点击</div><div class="vl">${health.gsc28d ? health.gsc28d.clicks : "—"}</div></div>
              <div class="kpi"><div class="lb">GSC 28天曝光 / 均排</div><div class="vl" style="font-size:18px">${health.gsc28d ? `${health.gsc28d.impressions} / ${health.gsc28d.position ?? "—"}` : "未接入"}</div></div>
            </div>
            ${
              health.carrierDist.length
                ? `<div style="margin-bottom:12px;font-size:13px"><strong>内容载体分布：</strong>${health.carrierDist
                    .map((cd) => `<span class="chip">${escapeHtml(cd.label)} × ${cd.count}</span>`)
                    .join(" ")}</div>`
                : ""
            }
            <div class="grid grid-2">
              <div>
                <h3 style="font-size:14px;margin:0 0 10px">锚文本比例分布（对照 Amanda 自然度区间）</h3>
                ${anchorBarsHtml}
              </div>
              <div>
                <h3 style="font-size:14px;margin:0 0 10px">目标页分散度</h3>
                ${
                  health.targetPageDist.length === 0
                    ? `<div class="muted" style="font-size:13px">暂无数据</div>`
                    : health.targetPageDist
                        .map(
                          (tp) =>
                            `<div style="display:flex;justify-content:space-between;gap:8px;font-size:13px;padding:4px 0;border-bottom:1px solid var(--border)">
                              <span class="url">${escapeHtml(tp.url)}</span>
                              <strong>${tp.count}</strong>
                            </div>`,
                        )
                        .join("")
                }
              </div>
            </div>`
          : `<div class="empty">请先在站点档案里添加站点。</div>`
      }
    </div>

    <div class="grid grid-2">
      <div class="card">
        <h2>待查 Google 收录（${unindexedLive.length}）</h2>
        <p class="muted" style="font-size:12px;margin-bottom:10px">点「查Google」确认已收录后，点「已收录+升S」即可沉淀为种子外链。</p>
        ${
          unindexedLive.length === 0
            ? `<div class="empty">已上线外链全部查完收录啦！</div>`
            : `<table>
                <thead><tr><th>站点 / 平台</th><th>操作</th></tr></thead>
                <tbody>
                  ${unindexedLive
                    .map(
                      (s) => `<tr>
                        <td>
                          <div><strong>${escapeHtml(s.project_name || "")}</strong> · <a href="/backlinks/resources/${s.resource_id}">${escapeHtml(s.root_domain || "")}</a> <span class="chip">已提交 ${diffDaysBetween(s.submitted_at || s.created_at, new Date().toISOString()) ?? 0}天</span></div>
                          <div class="muted" style="font-size:11px">提交时间：${escapeHtml(toShanghai(s.submitted_at || s.created_at))}</div>
                          ${s.published_url ? `<div class="url"><a href="${escapeHtml(s.published_url)}" target="_blank" rel="noopener">${escapeHtml(s.published_url)}</a></div>` : ""}
                        </td>
                        <td>
                          <div class="actions">
                            ${
                              s.published_url
                                ? `<a class="btn secondary btn-sm" href="https://www.google.com/search?q=${encodeURIComponent(`site:${s.published_url}`)}" target="_blank" rel="noopener">查Google</a>`
                                : ""
                            }
                            <form method="post" action="/backlinks/submissions/${s.id}/index" style="display:inline">
                              <input type="hidden" name="promote_seed" value="1" />
                              <input type="hidden" name="redirect" value="/backlinks/reviews${currentProject ? `?project_id=${currentProject.id}` : ""}" />
                              <button type="submit" class="btn-sm">已收录+升S</button>
                            </form>
                          </div>
                        </td>
                      </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>`
        }
      </div>

      <div class="card">
        <h2>待回访 / 待重试（${pendingReview.length}）</h2>
        <p class="muted" style="font-size:12px;margin-bottom:10px">审核中定期回访；暂缓的换网络/换时间重试。</p>
        ${
          pendingReview.length === 0
            ? `<div class="empty">暂无待回访或暂缓记录。</div>`
            : `<table>
                <thead><tr><th>站点 / 平台</th><th>状态 / 备注</th><th>前往</th></tr></thead>
                <tbody>
                  ${pendingReview
                    .map(
                      (s) => `<tr>
                        <td><strong>${escapeHtml(s.project_name || "")}</strong> · <a href="/backlinks/resources/${s.resource_id}">${escapeHtml(s.root_domain || "")}</a></td>
                        <td>${statusPill(s.status, SUBMISSION_STATUS_LABELS)} <span class="muted" style="font-size:12px">${escapeHtml(s.notes || "")}</span></td>
                        <td><a class="btn secondary btn-sm" href="/backlinks?project_id=${s.project_id}&status=${escapeHtml(s.status)}">处理</a></td>
                      </tr>`,
                    )
                    .join("")}
                </tbody>
              </table>`
        }
      </div>
    </div>

    <div class="card">
      <h2>新增复盘日志 & 沉淀实操规则</h2>
      <form method="post" action="/backlinks/reviews" class="stack">
        <div class="grid grid-2">
          <label>复盘范围
            <select name="project_id">
              <option value="">全局复盘（所有站点）</option>
              ${projects.map((p) => `<option value="${p.id}"${p.id === currentProject?.id ? " selected" : ""}>单站：${escapeHtml(p.display_name)} (${escapeHtml(p.host)})</option>`).join("")}
            </select>
          </label>
          <label>复盘标题
            <input type="text" name="title" required placeholder="如：2026-12-W2 askauraloom 周复盘" />
          </label>
          <label>周期标签
            <input type="text" name="period_label" placeholder="如：2026-12-01 ~ 2026-12-07" />
          </label>
          <label>置顶精炼规则（若勾选置顶，将显示在每日执行页顶部）
            <input type="text" name="rule_summary" placeholder="如：优先打已收录的 S 级种子站，遇到要求挂徽章直接标不做" />
          </label>
        </div>
        <label>1. 观察到的现象（发了多少、收录和 GSC 曝光有何变化）
          <textarea name="observations" rows="2" placeholder="例：本周发了 8 条导航站，3 条已收录，首页曝光环比涨 30%"></textarea>
        </label>
        <label>2. 踩坑与教训
          <textarea name="pitfalls" rows="2" placeholder="例：某类模板站全要挂徽章；中文站流量门槛 1000 太严"></textarea>
        </label>
        <label>3. 下阶段行动结论 / 规则调整
          <textarea name="conclusions" rows="2" placeholder="例：下周重点补核心内页的长尾锚文本；把 X、Y 升为 S 级"></textarea>
        </label>
        <div class="checks">
          <label><input type="checkbox" name="is_pinned_rule" value="1" /> 置顶为「实操规则卡片」（出现在每日执行页顶部）</label>
        </div>
        <div><button type="submit">保存复盘（自动冻结当前数据快照）</button></div>
      </form>
    </div>

    <div class="card">
      <h2>复盘沉淀记录（${reviews.length}）</h2>
      ${
        reviews.length === 0
          ? `<div class="empty">还没有复盘记录。每发完一轮外链花 2 分钟写一条，越积累越值钱。</div>`
          : reviews
              .map((rv) => {
                const snap = safeJsonParse<Record<string, unknown>>(rv.snapshot_json, {});
                return `<div id="review-${rv.id}" class="card" style="background:var(--panel2);margin-bottom:10px">
                  <div style="display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;align-items:center;margin-bottom:8px">
                    <div>
                      ${rv.is_pinned_rule ? `<span class="chip pill-seed">置顶规则</span>` : ""}
                      <strong>${escapeHtml(rv.title)}</strong>
                      <span class="chip">${rv.project_name ? escapeHtml(rv.project_name) : "全局"}</span>
                      ${rv.period_label ? `<span class="muted" style="font-size:12px">${escapeHtml(rv.period_label)}</span>` : ""}
                      <span class="muted" style="font-size:12px;margin-left:6px">${escapeHtml(toShanghai(rv.created_at))}</span>
                    </div>
                    <form method="post" action="/backlinks/reviews/${rv.id}/toggle-pin" style="display:inline">
                      <button type="submit" class="btn-sm secondary">${rv.is_pinned_rule ? "取消置顶" : "置顶为规则"}</button>
                    </form>
                  </div>
                  ${
                    snap && Object.keys(snap).length
                      ? `<div class="muted" style="font-size:12px;margin-bottom:8px">
                          数据快照：有效外链 ${escapeHtml(String(snap.totalActive ?? "—"))} · 上线 ${escapeHtml(String(snap.liveCount ?? "—"))} · 收录 ${escapeHtml(String(snap.indexedCount ?? "—"))}
                          ${snap.gscImpressions != null ? ` · GSC 28天曝光 ${escapeHtml(String(snap.gscImpressions))} / 点击 ${escapeHtml(String(snap.gscClicks ?? 0))}` : ""}
                        </div>`
                      : ""
                  }
                  ${rv.rule_summary ? `<div style="color:#fde68a;font-size:13px;margin-bottom:6px"><strong>精炼规则：</strong>${escapeHtml(rv.rule_summary)}</div>` : ""}
                  ${rv.observations ? `<div style="font-size:13px;margin-bottom:4px"><strong>现象：</strong>${escapeHtml(rv.observations)}</div>` : ""}
                  ${rv.pitfalls ? `<div style="font-size:13px;margin-bottom:4px"><strong>踩坑：</strong>${escapeHtml(rv.pitfalls)}</div>` : ""}
                  ${rv.conclusions ? `<div style="font-size:13px"><strong>结论：</strong>${escapeHtml(rv.conclusions)}</div>` : ""}
                </div>`;
              })
              .join("")
      }
    </div>
  `;

  return c.html(layout({ title: "复盘与巡检 · 外链工作台", active: "backlinks", body, flash: c.req.query("flash") || null }));
});

backlinksRoutes.post("/reviews", async (c) => {
  const form = await c.req.formData();
  const projectIdRaw = String(form.get("project_id") || "").trim();
  const projectId = projectIdRaw ? Number(projectIdRaw) : null;
  const title = String(form.get("title") || "").trim();
  if (!title) return c.redirect(flashUrl("/backlinks/reviews", "请填写复盘标题"));

  let snapshot: Record<string, unknown> = {};
  if (projectId) {
    const p = await c.env.DB.prepare(`SELECT metrics_site_id FROM bl_projects WHERE id = ?`)
      .bind(projectId)
      .first<{ metrics_site_id: string | null }>();
    const h = await getProjectHealthStats(c.env.DB, projectId, p?.metrics_site_id);
    snapshot = {
      totalActive: h.totalActive,
      liveCount: h.liveCount,
      indexedCount: h.indexedCount,
      dofollowCount: h.dofollowCount,
      gscClicks: h.gsc28d?.clicks ?? null,
      gscImpressions: h.gsc28d?.impressions ?? null,
      gscPosition: h.gsc28d?.position ?? null,
    };
  } else {
    const agg = await c.env.DB.prepare(
      `SELECT
        COUNT(*) AS totalActive,
        SUM(CASE WHEN status = 'live' THEN 1 ELSE 0 END) AS liveCount,
        SUM(CASE WHEN google_indexed = 1 THEN 1 ELSE 0 END) AS indexedCount
       FROM bl_submissions WHERE status IN ('live', 'pending_review', 'todo_retry')`,
    ).first<{ totalActive: number; liveCount: number; indexedCount: number }>();
    snapshot = {
      totalActive: agg?.totalActive ?? 0,
      liveCount: agg?.liveCount ?? 0,
      indexedCount: agg?.indexedCount ?? 0,
    };
  }

  await c.env.DB.prepare(
    `INSERT INTO bl_reviews (project_id, title, period_label, snapshot_json, observations, pitfalls, conclusions, is_pinned_rule, rule_summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      projectId,
      title,
      String(form.get("period_label") || "").trim() || null,
      JSON.stringify(snapshot),
      String(form.get("observations") || "").trim() || null,
      String(form.get("pitfalls") || "").trim() || null,
      String(form.get("conclusions") || "").trim() || null,
      form.get("is_pinned_rule") === "1" ? 1 : 0,
      String(form.get("rule_summary") || "").trim() || null,
    )
    .run();

  return c.redirect(flashUrl(`/backlinks/reviews${projectId ? `?project_id=${projectId}` : ""}`, "复盘已保存并冻结数据快照"));
});

backlinksRoutes.post("/reviews/:id/toggle-pin", async (c) => {
  const id = Number(c.req.param("id"));
  await c.env.DB.prepare(
    `UPDATE bl_reviews SET is_pinned_rule = CASE WHEN is_pinned_rule = 1 THEN 0 ELSE 1 END, updated_at = datetime('now') WHERE id = ?`,
  )
    .bind(id)
    .run();
  return c.redirect(flashUrl("/backlinks/reviews", "已更新置顶规则状态"));
});
