-- Empty by default. A project-wide grant must not follow a renamed or rebound project.
CREATE UNIQUE INDEX project_member_identity ON projects(id, site, project_key, backlog_project_id);

-- statement-breakpoint
CREATE TABLE project_member_grants (
  environment TEXT NOT NULL CHECK (environment IN ('staging', 'production')),
  issuer TEXT NOT NULL,
  audience TEXT NOT NULL,
  project_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  backlog_project_id INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  PRIMARY KEY (environment, issuer, audience, project_id),
  FOREIGN KEY (project_id, issuer, project_key, backlog_project_id)
    REFERENCES projects(id, site, project_key, backlog_project_id)
);
