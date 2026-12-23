-- Older Workers count their own calls and never set started_day.
-- Keep those rows unmarked so a rolling deploy or rollback cannot count a call twice.
ALTER TABLE ai_jobs ADD COLUMN started_day TEXT;

-- statement-breakpoint
ALTER TABLE ai_jobs ADD COLUMN succeeded INTEGER NOT NULL DEFAULT 0 CHECK (succeeded IN (0, 1));

-- statement-breakpoint
CREATE TRIGGER ai_usage_started
AFTER UPDATE OF phase ON ai_jobs
WHEN OLD.phase = 'waiting' AND NEW.phase = 'running' AND NEW.started_day IS NOT NULL
BEGIN
  INSERT INTO ai_daily(day, started, completed) VALUES (NEW.started_day, 1, 0)
  ON CONFLICT(day) DO UPDATE SET started = started + 1;
END;

-- statement-breakpoint
CREATE TRIGGER ai_usage_completed
AFTER UPDATE OF phase ON ai_jobs
WHEN OLD.phase = 'running' AND NEW.phase = 'done' AND NEW.succeeded = 1 AND OLD.started_day IS NOT NULL
BEGIN
  UPDATE ai_daily SET completed = completed + 1 WHERE day = OLD.started_day;
END;
