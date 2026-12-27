-- A browser may still be waiting for a response when another tab replaces
-- the preview, or after the normal 24-hour cleanup. Keep only proof that
-- this particular attempt did not create an issue, never the payload.
CREATE TABLE submission_not_created (
  root TEXT NOT NULL,
  token TEXT NOT NULL,
  rejected INTEGER NOT NULL,
  PRIMARY KEY (root, token)
) WITHOUT ROWID;
-- statement-breakpoint
CREATE TRIGGER submission_replaced
BEFORE UPDATE OF token ON submissions
WHEN OLD.token <> NEW.token AND OLD.phase IN ('preview','uploading','cancelled','rejected')
BEGIN
  INSERT INTO submission_not_created VALUES (OLD.root, OLD.token, OLD.phase = 'rejected');
END;
-- statement-breakpoint
CREATE TRIGGER submission_expired
BEFORE DELETE ON submissions
WHEN OLD.phase IN ('preview','uploading','cancelled','rejected')
BEGIN
  INSERT INTO submission_not_created VALUES (OLD.root, OLD.token, OLD.phase = 'rejected');
END;
-- statement-breakpoint
-- A successful issue applies to all versions. Older attempts can no longer
-- independently unlock this root, even after its success receipt expires.
CREATE TRIGGER submission_completed
AFTER UPDATE OF phase ON submissions
WHEN NEW.phase = 'created'
BEGIN
  DELETE FROM submission_not_created WHERE root = NEW.root;
END;
