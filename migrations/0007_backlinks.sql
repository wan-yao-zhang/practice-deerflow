-- Backlink Workbench schema (resource library, site profiles, submissions, reviews & pinned rules)

CREATE TABLE IF NOT EXISTS bl_resources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  root_domain TEXT NOT NULL UNIQUE,
  name TEXT,
  submit_url TEXT,
  sample_urls_json TEXT,
  alias_group TEXT,
  resource_type TEXT NOT NULL DEFAULT 'directory',
  language TEXT NOT NULL DEFAULT 'en',
  pricing TEXT NOT NULL DEFAULT 'free',
  monthly_traffic INTEGER,
  dr INTEGER,
  grade TEXT NOT NULL DEFAULT 'unrated',
  is_seed INTEGER NOT NULL DEFAULT 0,
  auth_type TEXT NOT NULL DEFAULT 'unknown',
  requires_badge INTEGER NOT NULL DEFAULT 0,
  source_batch TEXT,
  practice_status TEXT NOT NULL DEFAULT 'untested',
  measured_rel TEXT,
  measured_at TEXT,
  used_sites_json TEXT,
  skip_reason TEXT,
  findings TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bl_resources_grade_status ON bl_resources(grade, practice_status);
CREATE INDEX IF NOT EXISTS idx_bl_resources_seed ON bl_resources(is_seed DESC, dr DESC);
CREATE INDEX IF NOT EXISTS idx_bl_resources_type_lang ON bl_resources(resource_type, language);

CREATE TABLE IF NOT EXISTS bl_projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  metrics_site_id TEXT REFERENCES metrics_sites(id) ON DELETE SET NULL,
  host TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  founder_name TEXT,
  founder_bio TEXT,
  register_email TEXT,
  tagline TEXT,
  short_desc TEXT,
  long_desc TEXT,
  logo_url TEXT,
  categories TEXT,
  target_pages_json TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS bl_submissions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES bl_projects(id) ON DELETE CASCADE,
  resource_id INTEGER NOT NULL REFERENCES bl_resources(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'draft',
  target_url TEXT,
  anchor_type TEXT NOT NULL DEFAULT 'naked',
  anchor_text TEXT,
  published_url TEXT,
  measured_rel TEXT,
  has_utm_or_ref INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  link_found INTEGER,
  last_checked_at TEXT,
  google_indexed INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT,
  account_note TEXT,
  notes TEXT,
  submitted_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(project_id, resource_id)
);

CREATE INDEX IF NOT EXISTS idx_bl_submissions_project_status ON bl_submissions(project_id, status);
CREATE INDEX IF NOT EXISTS idx_bl_submissions_resource ON bl_submissions(resource_id);
CREATE INDEX IF NOT EXISTS idx_bl_submissions_indexed ON bl_submissions(google_indexed, status);

CREATE TABLE IF NOT EXISTS bl_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER REFERENCES bl_projects(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  period_label TEXT,
  snapshot_json TEXT,
  observations TEXT,
  pitfalls TEXT,
  conclusions TEXT,
  is_pinned_rule INTEGER NOT NULL DEFAULT 0,
  rule_summary TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bl_reviews_pinned ON bl_reviews(is_pinned_rule DESC, created_at DESC);

-- Seed initial backlink projects from existing metrics_sites
INSERT OR IGNORE INTO bl_projects (metrics_site_id, host, display_name, register_email, target_pages_json)
SELECT
  id,
  host,
  COALESCE(display_name, host),
  'hi@' || host,
  '[{"url":"https://' || host || '/","label":"首页","kind":"home"}]'
FROM metrics_sites;
