-- Track average Google index speed (in days) per backlink platform

ALTER TABLE bl_resources ADD COLUMN avg_index_days REAL;

CREATE INDEX IF NOT EXISTS idx_bl_resources_index_speed ON bl_resources(is_seed DESC, avg_index_days ASC);
