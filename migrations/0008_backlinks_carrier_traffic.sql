-- Add content carrier, cold-start traffic channel flag, and citation angle to bl_resources

ALTER TABLE bl_resources ADD COLUMN content_carrier TEXT NOT NULL DEFAULT 'general';
ALTER TABLE bl_resources ADD COLUMN brings_traffic INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bl_resources ADD COLUMN citation_angle TEXT;

CREATE INDEX IF NOT EXISTS idx_bl_resources_carrier_traffic ON bl_resources(content_carrier, brings_traffic DESC);
