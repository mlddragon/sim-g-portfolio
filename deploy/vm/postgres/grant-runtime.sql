-- Run by the migration job as gateway_migrator (the schema owner) after every
-- migration run, so new tables are covered. Idempotent. The runtime gets only
-- what the gateway uses: no TRUNCATE or sequence changes, nothing on the
-- migration ledger, and row removal only where owner decision O9 and the
-- safety-review sweep (below) allow it.
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO gateway_runtime;
REVOKE ALL ON TABLE gateway_schema_migrations FROM gateway_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO gateway_runtime;

-- O9 (14b design, section 5.5): the ChatGPT connector's sweep removes expired
-- sign-in and token rows from these five tables and no others. A table not
-- yet migrated is skipped, so an older schema still grants cleanly.
DO $oauth_sweep$
DECLARE
  name text;
BEGIN
  FOREACH name IN ARRAY ARRAY[
    'oauth_authorization_requests',
    'oauth_authorization_codes',
    'oauth_access_tokens',
    'oauth_refresh_tokens',
    'oauth_grants'
  ] LOOP
    IF to_regclass(format('public.%I', name)) IS NOT NULL THEN
      EXECUTE format('GRANT DELETE ON TABLE public.%I TO gateway_runtime', name);
    END IF;
  END LOOP;
END $oauth_sweep$;

-- Safety review (SR-7, #178): the gateway's sweep removes fresh-sign-in rows
-- a day after they expire, fail or are used. DELETE on this one table only.
-- Skipped before migration 000014.
DO $safety_review_sweep$
BEGIN
  IF to_regclass('public.safety_review_signins') IS NOT NULL THEN
    GRANT DELETE ON TABLE public.safety_review_signins TO gateway_runtime;
  END IF;
END $safety_review_sweep$;
