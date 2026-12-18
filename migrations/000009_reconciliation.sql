-- Provider reconciliation and record adoption
-- (docs/engineering/2026-11-10-reconciliation-design.md). Identifiers,
-- provider versions and content hashes only: no titles, bodies or excerpts.

-- One finding per provider record that the gateway's integrity markers do
-- not match. The owner decides each one (owner ruling 2026-11-10); a later
-- slice may let others decide findings on their own records.
CREATE TABLE reconciliation_findings (
  id text PRIMARY KEY CHECK (id ~ '^rcf_[A-Za-z0-9_-]{22}$'),
  provider text NOT NULL CHECK (provider IN ('notion', 'drive')),
  provider_record_id text NOT NULL CHECK (
    length(provider_record_id) BETWEEN 1 AND 512
  ),
  root_ref text NOT NULL CHECK (length(root_ref) BETWEEN 1 AND 512),
  kind text NOT NULL CHECK (kind IN ('unmanaged', 'drifted', 'unknown_operation')),
  status text NOT NULL CHECK (status IN ('open', 'adopted', 'dismissed', 'superseded')),
  detected_by text NOT NULL CHECK (detected_by IN ('scan', 'operation', 'restore')),
  observed_provider_version text NOT NULL CHECK (
    length(observed_provider_version) BETWEEN 1 AND 512
  ),
  observed_content_hash text CHECK (
    observed_content_hash IS NULL OR observed_content_hash ~ '^[0-9a-f]{64}$'
  ),
  first_detected_at timestamptz NOT NULL,
  last_detected_at timestamptz NOT NULL,
  decided_by_principal_id text REFERENCES principals(id) ON DELETE RESTRICT,
  decided_at timestamptz,
  CHECK (last_detected_at >= first_detected_at),
  -- A person decides adopted and dismissed findings; supersession is the
  -- gateway's own (the record changed or became consistent again).
  CHECK (
    (status = 'open' AND decided_at IS NULL AND decided_by_principal_id IS NULL)
    OR (status IN ('adopted', 'dismissed')
      AND decided_at IS NOT NULL AND decided_by_principal_id IS NOT NULL)
    OR (status = 'superseded' AND decided_at IS NOT NULL
      AND decided_by_principal_id IS NULL)
  )
);

CREATE UNIQUE INDEX reconciliation_findings_open_record_idx
  ON reconciliation_findings (provider, provider_record_id)
  WHERE status = 'open';

CREATE INDEX reconciliation_findings_open_idx
  ON reconciliation_findings (first_detected_at, id)
  WHERE status = 'open';

CREATE INDEX reconciliation_findings_record_idx
  ON reconciliation_findings (provider, provider_record_id, decided_at DESC);

-- The scan's progress per governed root, so incremental scans read only
-- records edited since the last one.
CREATE TABLE reconciliation_scan_state (
  root_ref text PRIMARY KEY CHECK (length(root_ref) BETWEEN 1 AND 512),
  provider text NOT NULL CHECK (provider IN ('notion', 'drive')),
  watermark timestamptz,
  last_full_scan_at timestamptz,
  last_scan_at timestamptz NOT NULL,
  last_outcome text NOT NULL CHECK (last_outcome IN ('completed', 'partial', 'failed'))
);

-- The owner confirms adopting a finding in a browser, as approvals are
-- confirmed (14b design, section 4), so a prompt-injected model cannot adopt
-- anything.
ALTER TABLE browser_confirmations
  ADD COLUMN reconciliation_finding_id text
    REFERENCES reconciliation_findings(id) ON DELETE RESTRICT;
ALTER TABLE browser_confirmations
  DROP CONSTRAINT browser_confirmations_kind_check;
ALTER TABLE browser_confirmations
  ADD CONSTRAINT browser_confirmations_kind_check
    CHECK (kind IN ('elevation', 'approval', 'reconciliation'));
ALTER TABLE browser_confirmations
  ADD CONSTRAINT browser_confirmations_reconciliation_check
    CHECK ((kind = 'reconciliation') = (reconciliation_finding_id IS NOT NULL));
