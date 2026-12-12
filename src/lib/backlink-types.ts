export type ResourceType = "directory" | "profile" | "blog" | "guest_post" | "forum" | "other";
export type ContentCarrier =
  | "general"
  | "copy"
  | "image"
  | "video"
  | "audio"
  | "font"
  | "skill"
  | "mcp"
  | "tool"
  | "other";
export type ResourceGrade = "S" | "A" | "B" | "C" | "unrated";
export type PricingType = "free" | "freemium" | "paid" | "unknown";
export type AuthType = "none" | "email" | "oauth" | "unknown";
export type PracticeStatus = "untested" | "live" | "pending_review" | "todo_retry" | "paused" | "skip";
export type SubmissionStatus = "draft" | "pending_review" | "live" | "todo_retry" | "paused" | "skip";
export type AnchorType = "naked" | "brand" | "partial" | "generic" | "exact" | "website_field" | "image";

export const RESOURCE_TYPES: Array<{ value: ResourceType; label: string }> = [
  { value: "directory", label: "导航站" },
  { value: "profile", label: "Profile 资料页" },
  { value: "blog", label: "自建博客" },
  { value: "guest_post", label: "客座文章" },
  { value: "forum", label: "论坛帖" },
  { value: "other", label: "其他" },
];

export const RESOURCE_TYPE_LABELS: Record<string, string> = Object.fromEntries(
  RESOURCE_TYPES.map((t) => [t.value, t.label]),
);

export const CONTENT_CARRIERS: Array<{ value: ContentCarrier; label: string }> = [
  { value: "general", label: "通用/网站" },
  { value: "copy", label: "文案/文章" },
  { value: "image", label: "图片/视觉" },
  { value: "video", label: "视频" },
  { value: "audio", label: "音频" },
  { value: "font", label: "字体" },
  { value: "skill", label: "Skill" },
  { value: "mcp", label: "MCP" },
  { value: "tool", label: "工具/模板" },
  { value: "other", label: "其他" },
];

export const CONTENT_CARRIER_LABELS: Record<string, string> = Object.fromEntries(
  CONTENT_CARRIERS.map((c) => [c.value, c.label]),
);

export const GRADES: Array<{ value: ResourceGrade; label: string; desc: string }> = [
  { value: "S", label: "S 级 · 种子", desc: "实测稳、Google 收录快，新站第一批必打" },
  { value: "A", label: "A 级 · 主力", desc: "流量/权重不错，免费靠谱，日常主力" },
  { value: "B", label: "B 级 · 补充", desc: "小流量/Profile/nofollow，稀释锚文本用" },
  { value: "C", label: "C 级 · 观察/付费", desc: "审核慢、待观察或付费备选" },
  { value: "unrated", label: "未评级", desc: "新导入，待实测" },
];

export const GRADE_LABELS: Record<string, string> = Object.fromEntries(
  GRADES.map((g) => [g.value, g.label]),
);

export const PRICING_OPTIONS: Array<{ value: PricingType; label: string }> = [
  { value: "free", label: "免费" },
  { value: "freemium", label: "免费+付费插队" },
  { value: "paid", label: "纯付费" },
  { value: "unknown", label: "未知" },
];

export const PRICING_LABELS: Record<string, string> = Object.fromEntries(
  PRICING_OPTIONS.map((p) => [p.value, p.label]),
);

export const AUTH_OPTIONS: Array<{ value: AuthType; label: string }> = [
  { value: "none", label: "免登提交" },
  { value: "email", label: "邮箱注册" },
  { value: "oauth", label: "仅社交登录" },
  { value: "unknown", label: "未知" },
];

export const AUTH_LABELS: Record<string, string> = Object.fromEntries(
  AUTH_OPTIONS.map((a) => [a.value, a.label]),
);

/** Amanda 5-level priority: live > pending_review > todo_retry > paused > skip > untested */
export const PRACTICE_STATUS_PRIORITY: Record<PracticeStatus, number> = {
  live: 5,
  pending_review: 4,
  todo_retry: 3,
  paused: 2,
  skip: 1,
  untested: 0,
};

export const PRACTICE_STATUS_OPTIONS: Array<{ value: PracticeStatus; label: string }> = [
  { value: "untested", label: "未测" },
  { value: "live", label: "已上线" },
  { value: "pending_review", label: "审核中" },
  { value: "todo_retry", label: "待补发" },
  { value: "paused", label: "暂缓" },
  { value: "skip", label: "不做" },
];

export const PRACTICE_STATUS_LABELS: Record<string, string> = Object.fromEntries(
  PRACTICE_STATUS_OPTIONS.map((s) => [s.value, s.label]),
);

export const SUBMISSION_STATUS_OPTIONS: Array<{ value: SubmissionStatus; label: string }> = [
  { value: "draft", label: "今日草案" },
  { value: "pending_review", label: "审核中" },
  { value: "live", label: "已上线" },
  { value: "todo_retry", label: "待补发" },
  { value: "paused", label: "暂缓" },
  { value: "skip", label: "不做" },
];

export const SUBMISSION_STATUS_LABELS: Record<string, string> = Object.fromEntries(
  SUBMISSION_STATUS_OPTIONS.map((s) => [s.value, s.label]),
);

export const ANCHOR_TYPES: Array<{
  value: AnchorType;
  label: string;
  targetMin?: number;
  targetMax?: number;
}> = [
  { value: "naked", label: "裸链", targetMin: 35, targetMax: 45 },
  { value: "brand", label: "品牌词", targetMin: 25, targetMax: 30 },
  { value: "partial", label: "部分匹配/长尾", targetMin: 15, targetMax: 20 },
  { value: "generic", label: "泛锚文本", targetMin: 10, targetMax: 15 },
  { value: "exact", label: "精确匹配", targetMin: 0, targetMax: 10 },
  { value: "website_field", label: "Website 字段" },
  { value: "image", label: "图片链接" },
];

export const ANCHOR_TYPE_LABELS: Record<string, string> = Object.fromEntries(
  ANCHOR_TYPES.map((a) => [a.value, a.label]),
);

export const COMMON_SKIP_REASONS = [
  "仅付费/假免费",
  "要徽章/回链",
  "仅社交登录/邮箱白名单",
  "必填手机号/敏感信息",
  "暂停注册/无入口/仅邮件",
  "打不开/404/防火墙",
  "平台自动加ref/utm",
  "不对口/无网站字段/禁推广",
  "拦服务器IP（换网络重试）",
];

export interface BlResourceRow {
  id: number;
  root_domain: string;
  name: string | null;
  submit_url: string | null;
  sample_urls_json: string | null;
  alias_group: string | null;
  resource_type: ResourceType;
  content_carrier: ContentCarrier;
  brings_traffic: number;
  citation_angle: string | null;
  language: string;
  pricing: PricingType;
  monthly_traffic: number | null;
  dr: number | null;
  grade: ResourceGrade;
  is_seed: number;
  auth_type: AuthType;
  requires_badge: number;
  source_batch: string | null;
  practice_status: PracticeStatus;
  measured_rel: string | null;
  measured_at: string | null;
  avg_index_days: number | null;
  used_sites_json: string | null;
  skip_reason: string | null;
  findings: string | null;
  created_at: string;
  updated_at: string;
}

export interface TargetPageItem {
  url: string;
  label: string;
  kind: "home" | "feature";
  http_status?: number | null;
  checked_at?: string | null;
}

export interface BlProjectRow {
  id: number;
  metrics_site_id: string | null;
  host: string;
  display_name: string;
  founder_name: string | null;
  founder_bio: string | null;
  register_email: string | null;
  tagline: string | null;
  short_desc: string | null;
  long_desc: string | null;
  logo_url: string | null;
  categories: string | null;
  target_pages_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface BlSubmissionRow {
  id: number;
  project_id: number;
  resource_id: number;
  status: SubmissionStatus;
  target_url: string | null;
  anchor_type: AnchorType;
  anchor_text: string | null;
  published_url: string | null;
  measured_rel: string | null;
  has_utm_or_ref: number;
  http_status: number | null;
  link_found: number | null;
  last_checked_at: string | null;
  google_indexed: number;
  indexed_at: string | null;
  account_note: string | null;
  notes: string | null;
  submitted_at: string | null;
  created_at: string;
  updated_at: string;
  // Joined fields
  root_domain?: string;
  resource_name?: string | null;
  submit_url?: string | null;
  resource_type?: ResourceType;
  content_carrier?: ContentCarrier;
  brings_traffic?: number;
  grade?: ResourceGrade;
  is_seed?: number;
  dr?: number | null;
  monthly_traffic?: number | null;
  project_host?: string;
  project_name?: string;
}

export interface BlReviewRow {
  id: number;
  project_id: number | null;
  title: string;
  period_label: string | null;
  snapshot_json: string | null;
  observations: string | null;
  pitfalls: string | null;
  conclusions: string | null;
  is_pinned_rule: number;
  rule_summary: string | null;
  created_at: string;
  updated_at: string;
  project_host?: string | null;
  project_name?: string | null;
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
