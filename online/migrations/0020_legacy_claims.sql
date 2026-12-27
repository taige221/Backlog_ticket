-- Pre-upgrade clients may already be waiting on these attempts. We cannot
-- tell which of this finite set reached create, so preserve their exact
-- negative evidence until this root succeeds. New unconfirmed previews
-- still follow 0019 and do not gain a permanent record.
UPDATE submission_not_created SET cleanup=NULL WHERE cleanup IS NOT NULL;
-- statement-breakpoint
UPDATE submissions SET confirmed=1
WHERE confirmed IS NULL AND phase IN ('preview','uploading','cancelled');
