-- Parent requests through the approvals queue (Brain adoption amendment,
-- docs/engineering/2026-11-21-brain-adoption-and-personal-sections.md,
-- sections 3.4 and 4.7). A person asks a parent to act (a ride, a form) with
-- persist_knowledge and record type parent_request. It is a queue item, not
-- a Brain record: a pending approval on its own persist_knowledge operation.
--
-- NAMED EXCEPTION, PENDING OWNER APPROVAL (security review SR-13): the
-- request text (title at most 200 and details at most 1,000 characters) is
-- family content stored in PostgreSQL, against "PostgreSQL stores
-- operational state, not a mirror of Brain content". It is capped,
-- rate-limited per person and purged a fixed time after resolution (default
-- 30 days), keeping the row's identifiers and the audit events.
--
-- Versions 000011 and 000012 are reserved for other work in flight.

-- Every existing row is a held mutation, the only kind until now.
ALTER TABLE approval_requests
  ADD COLUMN kind text NOT NULL DEFAULT 'held_mutation'
  CHECK (kind IN ('held_mutation', 'parent_request'));

-- The request text, parent requests only; NULL once purged.
ALTER TABLE approval_requests
  ADD COLUMN parent_request jsonb
  CHECK (
    parent_request IS NULL
    OR (kind = 'parent_request' AND jsonb_typeof(parent_request) = 'object')
  );

-- A parent marks a parent request done; nothing else is ever done.
ALTER TABLE approval_requests DROP CONSTRAINT approval_requests_status_check;
ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_status_check
  CHECK (
    status IN (
      'pending', 'approved', 'declined', 'cancelled', 'superseded', 'impossible',
      'done'
    )
  );
ALTER TABLE approval_requests ADD CONSTRAINT approval_requests_kind_status_check
  CHECK (
    (kind = 'held_mutation' AND status <> 'done')
    OR (kind = 'parent_request'
      AND status IN ('pending', 'done', 'declined', 'cancelled'))
  );

-- Resolved requests whose text still waits for its purge.
CREATE INDEX approval_requests_parent_request_purge_idx
  ON approval_requests (resolved_at)
  WHERE parent_request IS NOT NULL;

-- A creator's own requests, pending and recently resolved.
CREATE INDEX approval_requests_parent_request_creator_idx
  ON approval_requests (requested_by_principal_id, created_at, id)
  WHERE kind = 'parent_request';
