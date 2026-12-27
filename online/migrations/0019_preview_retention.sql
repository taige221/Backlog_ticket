-- 0 = preview only, 1 = browser confirmed before recording its local claim.
-- Older clients did not distinguish these cases. Give their non-rejection
-- proofs a seven-day recovery window, including rows written before upgrade.
ALTER TABLE submissions ADD COLUMN confirmed INTEGER;
-- statement-breakpoint
ALTER TABLE submission_not_created ADD COLUMN cleanup INTEGER;
-- statement-breakpoint
UPDATE submission_not_created SET cleanup=unixepoch()+604800 WHERE rejected=0;
-- statement-breakpoint
CREATE INDEX submission_outcomes_cleanup ON submission_not_created(cleanup) WHERE cleanup IS NOT NULL;
-- statement-breakpoint
DROP TRIGGER submission_replaced;
-- statement-breakpoint
DROP TRIGGER submission_expired;
-- statement-breakpoint
CREATE TRIGGER submission_replaced
BEFORE UPDATE OF token ON submissions
WHEN OLD.token <> NEW.token AND OLD.phase IN ('preview','uploading','cancelled','rejected')
  AND (OLD.confirmed IS NOT 0 OR OLD.phase='rejected')
BEGIN
  INSERT INTO submission_not_created(root,token,rejected,cleanup)
    VALUES (OLD.root, OLD.token, OLD.phase='rejected',
      CASE WHEN OLD.confirmed IS NULL AND OLD.phase<>'rejected' THEN unixepoch()+604800 END);
END;
-- statement-breakpoint
CREATE TRIGGER submission_expired
BEFORE DELETE ON submissions
WHEN OLD.phase IN ('preview','uploading','cancelled','rejected')
  AND (OLD.confirmed IS NOT 0 OR OLD.phase='rejected')
BEGIN
  INSERT INTO submission_not_created(root,token,rejected,cleanup)
    VALUES (OLD.root, OLD.token, OLD.phase='rejected',
      CASE WHEN OLD.confirmed IS NULL AND OLD.phase<>'rejected' THEN unixepoch()+604800 END);
END;
