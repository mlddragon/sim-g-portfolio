-- Record fingerprints (docs/engineering/2026-11-21-brain-adoption-and-personal-sections.md,
-- section 4.3). SIM-G's integrity check moves from Notion page properties
-- into its own database, so existing Brain pages, which cannot carry custom
-- properties, become writable through SIM-G. Identifiers, provider versions
-- and content hashes only: no titles, bodies or excerpts. 000011 is reserved
-- for the multi-client connector design; the runner allows the gap.
CREATE TABLE record_fingerprints (
  provider text NOT NULL CHECK (provider IN ('notion', 'drive')),
  provider_record_id text NOT NULL CHECK (
    length(provider_record_id) BETWEEN 1 AND 512
  ),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  provider_version text NOT NULL CHECK (
    length(provider_version) BETWEEN 1 AND 512
  ),
  adopted_how text NOT NULL CHECK (
    adopted_how IN ('created', 'adopted_on_write', 'legacy_property')
  ),
  adopted_by_operation_id text NOT NULL CHECK (
    length(adopted_by_operation_id) BETWEEN 1 AND 512
  ),
  last_operation_id text NOT NULL CHECK (
    length(last_operation_id) BETWEEN 1 AND 512
  ),
  -- The owner adopted a drift finding and re-baselined the record.
  last_finding_id text CHECK (
    last_finding_id IS NULL OR last_finding_id ~ '^rcf_[A-Za-z0-9_-]{22}$'
  ),
  recorded_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK (updated_at >= recorded_at),
  PRIMARY KEY (provider, provider_record_id)
);
