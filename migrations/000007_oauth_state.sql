-- ChatGPT connector OAuth state (14b design, section 5.5). Hashes, bindings,
-- expiry and metadata only: no Brain content and no raw token, code, state,
-- nonce, cookie or CSRF value. The one raw secret-like value, the Google PKCE
-- verifier, is cleared when sign-in completes or fails.

CREATE TABLE oauth_authorization_requests (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 128),
  -- PostgreSQL caps regex repetition counts at 255, so the length is separate.
  redirect_uri text NOT NULL CHECK (
    length(redirect_uri) <= 512
    AND redirect_uri ~ '^https://chatgpt\.com/connector/oauth/[A-Za-z0-9_-]+$'
  ),
  chatgpt_state text NOT NULL CHECK (length(chatgpt_state) BETWEEN 1 AND 512),
  code_challenge text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  resource text NOT NULL CHECK (length(resource) BETWEEN 1 AND 512),
  scope text NOT NULL CHECK (scope = 'family_brain'),
  browser_binding_hash text NOT NULL CHECK (browser_binding_hash ~ '^[0-9a-f]{64}$'),
  client_address_hash text NOT NULL CHECK (client_address_hash ~ '^[0-9a-f]{64}$'),
  google_state_hash text NOT NULL UNIQUE CHECK (google_state_hash ~ '^[0-9a-f]{64}$'),
  google_nonce_hash text NOT NULL CHECK (google_nonce_hash ~ '^[0-9a-f]{64}$'),
  google_code_verifier text CHECK (
    google_code_verifier IS NULL OR google_code_verifier ~ '^[A-Za-z0-9._~-]{43,128}$'
  ),
  principal_id text REFERENCES principals(id) ON DELETE RESTRICT,
  google_issuer text CHECK (google_issuer IS NULL OR length(google_issuer) BETWEEN 1 AND 2048),
  google_subject text CHECK (google_subject IS NULL OR length(google_subject) BETWEEN 1 AND 512),
  google_authenticated_at timestamptz,
  csrf_token_hash text CHECK (csrf_token_hash IS NULL OR csrf_token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  signed_in_at timestamptz,
  consumed_at timestamptz,
  outcome text CHECK (outcome IN ('granted', 'cancelled', 'failed', 'evicted')),
  CHECK (expires_at > created_at),
  -- Sign-in sets all of its facts at once and clears the verifier.
  CHECK (
    (signed_in_at IS NULL AND principal_id IS NULL AND google_issuer IS NULL
      AND google_subject IS NULL AND google_authenticated_at IS NULL
      AND csrf_token_hash IS NULL)
    OR (signed_in_at IS NOT NULL AND principal_id IS NOT NULL
      AND google_issuer IS NOT NULL AND google_subject IS NOT NULL
      AND google_authenticated_at IS NOT NULL AND csrf_token_hash IS NOT NULL
      AND google_code_verifier IS NULL)
  ),
  CHECK ((consumed_at IS NULL) = (outcome IS NULL)),
  CHECK (consumed_at IS NULL OR google_code_verifier IS NULL),
  CHECK (outcome NOT IN ('granted', 'cancelled') OR signed_in_at IS NOT NULL)
);

CREATE INDEX oauth_authorization_requests_pending_idx
  ON oauth_authorization_requests (client_address_hash, created_at)
  WHERE signed_in_at IS NULL AND consumed_at IS NULL;

CREATE INDEX oauth_authorization_requests_binding_idx
  ON oauth_authorization_requests (browser_binding_hash)
  WHERE signed_in_at IS NOT NULL AND consumed_at IS NULL;

CREATE TABLE oauth_grants (
  id text PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 128),
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  google_issuer text NOT NULL CHECK (length(google_issuer) BETWEEN 1 AND 2048),
  google_subject text NOT NULL CHECK (length(google_subject) BETWEEN 1 AND 512),
  client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 128),
  scope text NOT NULL CHECK (scope = 'family_brain'),
  resource text NOT NULL CHECK (length(resource) BETWEEN 1 AND 512),
  created_at timestamptz NOT NULL,
  google_authenticated_at timestamptz NOT NULL,
  last_used_at timestamptz,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  revoke_reason text CHECK (
    revoke_reason IN ('replaced', 'code_reuse', 'refresh_reuse', 'binding_disabled', 'operator', 'restore')
  ),
  CHECK (absolute_expires_at > created_at),
  CHECK ((revoked_at IS NULL) = (revoke_reason IS NULL))
);

-- One live grant per principal and client (5.3): a new grant revokes the old.
CREATE UNIQUE INDEX oauth_grants_one_live_idx
  ON oauth_grants (principal_id, client_id)
  WHERE revoked_at IS NULL;

CREATE TABLE oauth_authorization_codes (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  request_id text NOT NULL UNIQUE REFERENCES oauth_authorization_requests(id) ON DELETE RESTRICT,
  principal_id text NOT NULL REFERENCES principals(id) ON DELETE RESTRICT,
  google_issuer text NOT NULL CHECK (length(google_issuer) BETWEEN 1 AND 2048),
  google_subject text NOT NULL CHECK (length(google_subject) BETWEEN 1 AND 512),
  google_authenticated_at timestamptz NOT NULL,
  client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 128),
  redirect_uri text NOT NULL CHECK (length(redirect_uri) BETWEEN 1 AND 512),
  resource text NOT NULL CHECK (length(resource) BETWEEN 1 AND 512),
  scope text NOT NULL CHECK (scope = 'family_brain'),
  code_challenge text NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  grant_id text REFERENCES oauth_grants(id) ON DELETE RESTRICT,
  CHECK (expires_at > created_at),
  CHECK (grant_id IS NULL OR consumed_at IS NOT NULL)
);

CREATE TABLE oauth_refresh_tokens (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  grant_id text NOT NULL REFERENCES oauth_grants(id) ON DELETE RESTRICT,
  generation integer NOT NULL CHECK (generation > 0),
  issued_at timestamptz NOT NULL,
  idle_expires_at timestamptz NOT NULL,
  rotated_at timestamptz,
  CHECK (idle_expires_at > issued_at),
  CHECK (rotated_at IS NULL OR rotated_at >= issued_at),
  UNIQUE (grant_id, generation)
);

CREATE TABLE oauth_access_tokens (
  token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  grant_id text NOT NULL REFERENCES oauth_grants(id) ON DELETE RESTRICT,
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  CHECK (expires_at > issued_at)
);

CREATE INDEX oauth_access_tokens_grant_idx ON oauth_access_tokens (grant_id);

COMMENT ON TABLE oauth_authorization_requests IS
  'ChatGPT linking requests: 10-minute lifetime; hashes only, except the Google PKCE verifier until sign-in ends.';
COMMENT ON TABLE oauth_grants IS
  'One live ChatGPT grant per principal and client; revoked rows stay for audit.';
