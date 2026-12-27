-- A sync batch acknowledges its own changes in the same transaction as
-- its progress update. Any other file write invalidates the local manifest.
ALTER TABLE source_slots ADD COLUMN files_dirty INTEGER NOT NULL DEFAULT 0;

-- statement-breakpoint
-- Pre-migration writes were not tracked. Preserve published releases but
-- establish a trusted baseline the first time each old slot is reused.
UPDATE source_slots SET needs_reset=1 WHERE needs_reset=0;

-- statement-breakpoint
CREATE TRIGGER source_file_insert_dirty AFTER INSERT ON source_files BEGIN
  UPDATE source_slots SET files_dirty=1 WHERE bucket=NEW.bucket AND files_dirty=0;
END;

-- statement-breakpoint
CREATE TRIGGER source_file_delete_dirty AFTER DELETE ON source_files BEGIN
  UPDATE source_slots SET files_dirty=1 WHERE bucket=OLD.bucket AND files_dirty=0;
END;

-- statement-breakpoint
CREATE TRIGGER source_file_update_dirty AFTER UPDATE ON source_files BEGIN
  UPDATE source_slots SET files_dirty=1 WHERE bucket IN (OLD.bucket,NEW.bucket) AND files_dirty=0;
END;
