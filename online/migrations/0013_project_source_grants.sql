-- Opt in each repository separately. Removing a project's member policy
-- must not leave a grant that could reappear when the project is reconfigured.
CREATE TABLE project_source_grants (
  environment TEXT NOT NULL,
  issuer TEXT NOT NULL,
  audience TEXT NOT NULL,
  project_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  PRIMARY KEY (environment, issuer, audience, project_id, repo),
  FOREIGN KEY (environment, issuer, audience, project_id)
    REFERENCES project_member_grants(environment, issuer, audience, project_id) ON DELETE CASCADE
);
