-- When the owner was last reminded about open reconciliation findings
-- (docs/engineering/2026-11-10-reconciliation-design.md, section 5). Kept in
-- the database so a restart or a deploy does not send the reminder again;
-- the 2026-11-14 dev validation saw one on every start. One row only.
CREATE TABLE reconciliation_alerts (
  id smallint PRIMARY KEY CHECK (id = 1),
  last_reminder_at timestamptz NOT NULL
);
