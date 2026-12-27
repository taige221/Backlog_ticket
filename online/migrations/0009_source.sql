-- A bucket belongs to one project, repository and slot. Reuse requires a new
-- build id. The active rows together are a project's published manifest.
CREATE TABLE source_projects (
  project TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);

-- statement-breakpoint
CREATE TABLE source_slots (
  bucket INTEGER PRIMARY KEY AUTOINCREMENT CHECK(bucket BETWEEN 1 AND 9000000000),
  project TEXT NOT NULL REFERENCES source_projects(project),
  repo TEXT NOT NULL,
  slot INTEGER NOT NULL CHECK(slot IN (0,1)),
  phase TEXT NOT NULL CHECK(phase IN ('building','verified','active','retired')),
  build TEXT UNIQUE NOT NULL,
  sha TEXT NOT NULL,
  rules TEXT NOT NULL,
  manifest TEXT NOT NULL,
  file_count INTEGER NOT NULL,
  part INTEGER NOT NULL DEFAULT 0,
  needs_reset INTEGER NOT NULL DEFAULT 0,
  label TEXT NOT NULL,
  purpose TEXT NOT NULL,
  daily INTEGER NOT NULL,
  max_age INTEGER NOT NULL,
  checked_at INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL DEFAULT 0,
  tracks_remote INTEGER NOT NULL DEFAULT 0,
  protect_until INTEGER NOT NULL DEFAULT 0,
  release TEXT,
  UNIQUE(project,repo,slot)
);

-- statement-breakpoint
CREATE UNIQUE INDEX source_one_active ON source_slots(project,repo) WHERE phase='active';

-- statement-breakpoint
CREATE TABLE source_releases (
  token TEXT PRIMARY KEY NOT NULL,
  project TEXT NOT NULL,
  members TEXT NOT NULL
);

-- statement-breakpoint
-- A failed guard inserts 0 and forces the entire D1 batch to roll back.
CREATE TABLE source_assert (ok INTEGER NOT NULL CHECK(ok=1));

-- statement-breakpoint
CREATE TABLE source_leases (
  token TEXT NOT NULL,
  build TEXT NOT NULL,
  expires INTEGER NOT NULL,
  PRIMARY KEY(build,token)
);

-- statement-breakpoint
CREATE INDEX source_lease_expiry ON source_leases(expires);

-- statement-breakpoint
CREATE INDEX source_lease_token ON source_leases(token);

-- statement-breakpoint
-- An OAuth grant alone confers no repository access. Provision separately.
CREATE TABLE source_grants (
  environment TEXT NOT NULL,
  issuer TEXT NOT NULL,
  audience TEXT NOT NULL,
  subject TEXT NOT NULL,
  project_id TEXT NOT NULL,
  repo TEXT NOT NULL,
  PRIMARY KEY(environment,issuer,audience,subject,project_id,repo),
  FOREIGN KEY(environment,issuer,audience,subject,project_id)
    REFERENCES grants(environment,issuer,audience,subject,project_id) ON DELETE CASCADE
);

-- statement-breakpoint
CREATE TABLE source_files (
  id INTEGER PRIMARY KEY,
  bucket INTEGER NOT NULL CHECK(bucket > 0 AND id >= bucket*1000000 AND id < (bucket+1)*1000000),
  path TEXT NOT NULL,
  path_fold TEXT NOT NULL,
  digest TEXT NOT NULL,
  body TEXT NOT NULL,
  short TEXT NOT NULL,
  UNIQUE(bucket,path)
);

-- statement-breakpoint
CREATE VIRTUAL TABLE source_body USING fts5(body,content='source_files',content_rowid='id',
  detail=none,columnsize=0,tokenize='trigram case_sensitive 1');

-- statement-breakpoint
CREATE VIRTUAL TABLE source_path USING fts5(path_fold,content='source_files',content_rowid='id',
  detail=none,columnsize=0,tokenize='trigram case_sensitive 1');

-- statement-breakpoint
CREATE VIRTUAL TABLE source_short USING fts5(short,content='source_files',content_rowid='id',
  detail=none,columnsize=0,tokenize='ascii');

-- statement-breakpoint
CREATE TRIGGER source_insert AFTER INSERT ON source_files BEGIN
  INSERT INTO source_body(rowid,body) VALUES (NEW.id,NEW.body);
  INSERT INTO source_path(rowid,path_fold) VALUES (NEW.id,NEW.path_fold);
  INSERT INTO source_short(rowid,short) VALUES (NEW.id,NEW.short);
END;

-- statement-breakpoint
CREATE TRIGGER source_delete AFTER DELETE ON source_files BEGIN
  INSERT INTO source_body(source_body,rowid,body) VALUES ('delete',OLD.id,OLD.body);
  INSERT INTO source_path(source_path,rowid,path_fold) VALUES ('delete',OLD.id,OLD.path_fold);
  INSERT INTO source_short(source_short,rowid,short) VALUES ('delete',OLD.id,OLD.short);
END;

-- statement-breakpoint
CREATE TRIGGER source_move AFTER UPDATE OF path_fold ON source_files BEGIN
  INSERT INTO source_path(source_path,rowid,path_fold) VALUES ('delete',OLD.id,OLD.path_fold);
  INSERT INTO source_path(rowid,path_fold) VALUES (NEW.id,NEW.path_fold);
END;

-- statement-breakpoint
CREATE TRIGGER source_edit AFTER UPDATE OF body,short ON source_files BEGIN
  INSERT INTO source_body(source_body,rowid,body) VALUES ('delete',OLD.id,OLD.body);
  INSERT INTO source_short(source_short,rowid,short) VALUES ('delete',OLD.id,OLD.short);
  INSERT INTO source_body(rowid,body) VALUES (NEW.id,NEW.body);
  INSERT INTO source_short(rowid,short) VALUES (NEW.id,NEW.short);
END;
