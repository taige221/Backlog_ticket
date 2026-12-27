-- The root is a digest of the account, project and browser root ID. No ticket
-- content, filenames, file bytes, OAuth credentials or raw session IDs.
CREATE TABLE submissions (
  root TEXT PRIMARY KEY NOT NULL,
  owner TEXT NOT NULL,
  token TEXT UNIQUE NOT NULL,
  session TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('preview','uploading','cancelled','sending','pending','rejected','created')),
  fingerprint TEXT NOT NULL,
  checks TEXT NOT NULL,
  files TEXT,
  uploads TEXT,
  issue_key TEXT,
  started INTEGER,
  expires INTEGER,
  cleanup INTEGER
);
CREATE INDEX submissions_cleanup ON submissions(cleanup) WHERE cleanup IS NOT NULL;
