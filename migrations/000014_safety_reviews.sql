-- A parent's safety review of a minor's personal section (Brain adoption
-- amendment, docs/engineering/2026-11-21-brain-adoption-and-personal-sections.md,
-- sections 3.3 and 4.6, with security review rules SR-7 to SR-10 and SR-22).
-- Either parent, alone, for a serious wellbeing concern: 20 minutes of
-- read-only access to the chosen roots of the child's section, for records
-- created or last edited in a date range, through one client grant. The
-- other parent is told in-band and by email; the child is not told.
--
-- The reason is family content and lives only in safety_reviews.reason:
-- never in audit events, logs, the alert email or any other table (SR-10).
--
-- Version 000011 stays reserved for the multi-client design.

-- Minor status is a server-side principal attribute; absent means not
-- reviewable (SR-22). Only a family participant can be a minor, so a parent
-- can never target the other parent or themselves.
ALTER TABLE principals ADD COLUMN minor boolean NOT NULL DEFAULT false;
ALTER TABLE principals ADD CONSTRAINT principals_minor_participant_check
  CHECK (NOT minor OR role = 'family_participant');

-- The fresh Google sign-in that starts or stops a review (SR-7). Hashes and
-- metadata only; the PKCE verifier is cleared when sign-in ends.
CREATE TABLE safety_review_signins (
  id text PRIMARY KEY CHECK (id ~ '^srs_[A-Za-z0-9_-]{22}$'),
  browser_binding_hash text NOT NULL CHECK (browser_binding_hash ~ '^[0-9a-f]{64}$'),
  google_state_hash text NOT NULL UNIQUE CHECK (google_state_hash ~ '^[0-9a-f]{64}$'),
  google_nonce_hash text NOT NULL CHECK (google_nonce_hash ~ '^[0-9a-f]{64}$'),
  google_code_verifier text CHECK (
    google_code_verifier IS NULL OR google_code_verifier ~ '^[A-Za-z0-9._~-]{43,128}$'
  ),
  principal_id text REFERENCES principals(id) ON DELETE RESTRICT,
  google_auth_time timestamptz,
  csrf_token_hash text CHECK (csrf_token_hash IS NULL OR csrf_token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  signed_in_at timestamptz,
  failed_at timestamptz,
  consumed_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK (
    (signed_in_at IS NULL AND principal_id IS NULL AND google_auth_time IS NULL
      AND csrf_token_hash IS NULL)
    OR (signed_in_at IS NOT NULL AND principal_id IS NOT NULL
      AND google_auth_time IS NOT NULL AND csrf_token_hash IS NOT NULL
      AND google_code_verifier IS NULL)
  ),
  CHECK (failed_at IS NULL OR (signed_in_at IS NULL AND google_code_verifier IS NULL)),
  CHECK (consumed_at IS NULL OR signed_in_at IS NOT NULL)
);

CREATE INDEX safety_review_signins_binding_idx
  ON safety_review_signins (browser_binding_hash)
  WHERE signed_in_at IS NOT NULL AND consumed_at IS NULL;

CREATE TABLE safety_reviews (
  id text PRIMARY KEY CHECK (id ~ '^srv_[A-Za-z0-9_-]{22}$'),
  parent_principal_id text NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  child_principal_id text NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  -- The one client grant the review reads through (SR-8 item 3).
  grant_id text NOT NULL REFERENCES oauth_grants(id) ON DELETE RESTRICT,
  -- The child's registered personal roots chosen as categories (SR-8 item 1).
  root_refs jsonb NOT NULL CHECK (
    jsonb_typeof(root_refs) = 'array'
    AND jsonb_array_length(root_refs) BETWEEN 1 AND 20
  ),
  -- Created or last edited within these days, inclusive (SR-8 item 2).
  range_start date NOT NULL,
  range_end date NOT NULL,
  -- The specific reason, kept only here (SR-10 item 2).
  reason text NOT NULL CHECK (length(reason) BETWEEN 20 AND 1000),
  started_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  ended_reason text CHECK (
    ended_reason IN ('stopped', 'expired', 'grant_revoked', 'signed_out')
  ),
  CHECK (parent_principal_id <> child_principal_id),
  CHECK (range_end >= range_start AND range_end - range_start <= 3660),
  -- Exactly 20 minutes, never extended (owner ruling 2026-11-21).
  CHECK (expires_at = started_at + interval '20 minutes'),
  CHECK ((ended_at IS NULL) = (ended_reason IS NULL)),
  CHECK (ended_at IS NULL OR ended_at >= started_at)
);

-- At most one active review per parent (SR-22).
CREATE UNIQUE INDEX safety_reviews_one_active_per_parent_idx
  ON safety_reviews (parent_principal_id)
  WHERE ended_at IS NULL;

-- Cooldown, daily cap and the readout look back by parent, child and time.
CREATE INDEX safety_reviews_child_started_idx
  ON safety_reviews (child_principal_id, started_at);

-- The in-band notice to the other parent (SR-9 item 2), committed with the
-- review and its audit row. They see it on their next list_approvals.
CREATE TABLE safety_review_notices (
  safety_review_id text NOT NULL REFERENCES safety_reviews(id) ON DELETE RESTRICT,
  recipient_principal_id text NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL,
  PRIMARY KEY (safety_review_id, recipient_principal_id)
);

-- Each record read through a review, by Brain record ID only (SR-10 item 3).
CREATE TABLE safety_review_reads (
  safety_review_id text NOT NULL REFERENCES safety_reviews(id) ON DELETE RESTRICT,
  brain_record_id text NOT NULL CHECK (length(brain_record_id) BETWEEN 1 AND 512),
  read_via text NOT NULL CHECK (read_via IN ('search_brain', 'fetch_record')),
  first_read_at timestamptz NOT NULL,
  last_read_at timestamptz NOT NULL,
  read_count integer NOT NULL CHECK (read_count > 0),
  CHECK (last_read_at >= first_read_at),
  PRIMARY KEY (safety_review_id, brain_record_id, read_via)
);

COMMENT ON TABLE safety_reviews IS
  'Parental safety review sessions (amendment 3.3, 4.6). reason is family content kept only here; never copied to audit, logs or email.';
COMMENT ON COLUMN safety_reviews.reason IS
  'The parent''s specific reason; never leaves this column (SR-10).';
COMMENT ON TABLE safety_review_signins IS
  'Fresh Google sign-ins for starting or stopping a safety review: hashes only, except the PKCE verifier until sign-in ends.';
COMMENT ON TABLE safety_review_reads IS
  'Brain record IDs read through each safety review, for both parents'' readout; no titles or content.';
