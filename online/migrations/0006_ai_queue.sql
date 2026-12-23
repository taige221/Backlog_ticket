-- No draft, image, provider key or model response is stored on the server.
CREATE TABLE ai_jobs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  session TEXT NOT NULL,
  project TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('generate', 'analyze')),
  phase TEXT NOT NULL CHECK (phase IN ('waiting', 'running', 'done')),
  expires INTEGER NOT NULL
);
CREATE UNIQUE INDEX ai_one_per_actor ON ai_jobs(actor) WHERE phase != 'done';
CREATE INDEX ai_jobs_expiry ON ai_jobs(expires);
CREATE INDEX ai_jobs_live ON ai_jobs(seq) WHERE phase != 'done';
CREATE TABLE ai_daily (
  day TEXT PRIMARY KEY,
  started INTEGER NOT NULL,
  completed INTEGER NOT NULL
);
