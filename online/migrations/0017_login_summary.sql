-- One summary per Backlog identity in this workbench. Never store session credentials here.
CREATE TABLE login_summary (
  environment TEXT NOT NULL,
  issuer TEXT NOT NULL,
  audience TEXT NOT NULL,
  backlog_user_id INTEGER NOT NULL CHECK (backlog_user_id > 0),
  account TEXT,
  display_name TEXT NOT NULL,
  first_login_at INTEGER NOT NULL,
  last_login_at INTEGER NOT NULL,
  login_count INTEGER NOT NULL CHECK (login_count > 0),
  PRIMARY KEY (environment, issuer, audience, backlog_user_id)
) WITHOUT ROWID;
