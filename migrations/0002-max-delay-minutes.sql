-- Adds jobs.max_delay_minutes: a random delay of 0 to N minutes per run, 0 = off.
--
-- Apply to an existing database BEFORE deploying the Worker that reads it:
--   wrangler d1 execute cronhub --remote --file=./migrations/0002-max-delay-minutes.sql
-- Fresh databases get this from schema.sql and do not need it.

ALTER TABLE jobs ADD COLUMN max_delay_minutes INTEGER NOT NULL DEFAULT 0;
