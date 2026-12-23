-- Separate databases per environment. No members are provisioned on migration.
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY NOT NULL,
  site TEXT NOT NULL,
  project_key TEXT NOT NULL,
  display_name TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  UNIQUE (site, project_key)
);

CREATE TABLE IF NOT EXISTS grants (
  environment TEXT NOT NULL CHECK (environment IN ('staging', 'production')),
  issuer TEXT NOT NULL,
  audience TEXT NOT NULL,
  subject TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  backlog_user_id INTEGER NOT NULL CHECK (backlog_user_id > 0),
  member_name TEXT NOT NULL CHECK (length(trim(member_name)) > 0),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  PRIMARY KEY (environment, issuer, audience, subject, project_id)
);
