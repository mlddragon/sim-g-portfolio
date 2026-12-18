-- Browser confirmation for the ChatGPT connector (14b design, section 4). An
-- elevated operation or an approval reached through MCP is confirmed by its
-- own principal in a browser, after a Google sign-in, so no confirmation
-- token ever reaches the model. Hashes and metadata only: the one raw
-- secret-like value, the Google PKCE verifier, is cleared at sign-in.

CREATE TABLE browser_confirmations (
  id text PRIMARY KEY CHECK (id ~ '^bcf_[A-Za-z0-9_-]{22}$'),
  kind text NOT NULL CHECK (kind IN ('elevation', 'approval')),
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  elevation_challenge_id text UNIQUE REFERENCES elevation_challenges(id) ON DELETE RESTRICT,
  approval_request_id text REFERENCES approval_requests(id) ON DELETE RESTRICT,
  policy_version text NOT NULL CHECK (length(policy_version) BETWEEN 1 AND 256),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  -- The latest sign-in attempt; opening the link again replaces it.
  browser_binding_hash text CHECK (
    browser_binding_hash IS NULL OR browser_binding_hash ~ '^[0-9a-f]{64}$'
  ),
  google_state_hash text UNIQUE CHECK (
    google_state_hash IS NULL OR google_state_hash ~ '^[0-9a-f]{64}$'
  ),
  google_nonce_hash text CHECK (
    google_nonce_hash IS NULL OR google_nonce_hash ~ '^[0-9a-f]{64}$'
  ),
  google_code_verifier text CHECK (
    google_code_verifier IS NULL OR google_code_verifier ~ '^[A-Za-z0-9._~-]{43,128}$'
  ),
  signed_in_at timestamptz,
  csrf_token_hash text CHECK (
    csrf_token_hash IS NULL OR csrf_token_hash ~ '^[0-9a-f]{64}$'
  ),
  confirmed_at timestamptz,
  cancelled_at timestamptz,
  consumed_at timestamptz,
  CHECK (expires_at > created_at),
  CHECK ((kind = 'elevation') = (elevation_challenge_id IS NOT NULL)),
  CHECK ((kind = 'approval') = (approval_request_id IS NOT NULL)),
  CHECK (
    signed_in_at IS NULL
    OR (csrf_token_hash IS NOT NULL AND google_code_verifier IS NULL
      AND browser_binding_hash IS NOT NULL)
  ),
  CHECK (confirmed_at IS NULL OR signed_in_at IS NOT NULL),
  CHECK (confirmed_at IS NULL OR cancelled_at IS NULL),
  CHECK (consumed_at IS NULL OR confirmed_at IS NOT NULL)
);

CREATE INDEX browser_confirmations_binding_idx
  ON browser_confirmations (browser_binding_hash)
  WHERE signed_in_at IS NOT NULL AND confirmed_at IS NULL AND cancelled_at IS NULL;
