-- A stopped call can still be running at the provider. It continues to use
-- a global slot, but does not prevent its owner from starting another job.
ALTER TABLE ai_jobs ADD COLUMN stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1));
ALTER TABLE ai_jobs ADD COLUMN investigation_id TEXT;
CREATE UNIQUE INDEX ai_one_active_per_actor ON ai_jobs(actor) WHERE phase != 'done' AND stopped = 0;
DROP INDEX ai_one_per_actor;
