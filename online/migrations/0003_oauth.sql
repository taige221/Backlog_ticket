-- Legacy grants have no Backlog project ID and cannot authorize an OAuth session.
ALTER TABLE projects ADD COLUMN backlog_project_id INTEGER
  CHECK (backlog_project_id IS NULL OR (typeof(backlog_project_id) = 'integer'
    AND backlog_project_id BETWEEN 1 AND 9007199254740991));

CREATE UNIQUE INDEX unique_backlog_project ON projects(site, backlog_project_id);

-- One atomic claim per authorization response. Retain the claim after logout until expiry.
-- No authorization code, access token, refresh token, browser cookie or profile in this table.
CREATE TABLE oauth_sessions (
  challenge TEXT PRIMARY KEY NOT NULL,
  session_hash TEXT UNIQUE,
  expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_expiry ON oauth_sessions(expires_at);
