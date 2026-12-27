-- Retired attempts need a short grace period for status requests already in
-- flight. A late legacy create must not make an acknowledged proof permanent.
ALTER TABLE submission_not_created ADD COLUMN acknowledged INTEGER NOT NULL DEFAULT 0;
