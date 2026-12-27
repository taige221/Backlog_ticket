-- Only the authorized Worker can access a checkpoint. Actor is stable across
-- logins. A new session must still pass the current project and source grants.
CREATE TABLE investigations (
  id TEXT PRIMARY KEY NOT NULL,
  actor TEXT NOT NULL,
  project TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK(status IN (
    'ready','running','unknown','done','failed','choose','cancelled','acked','expired'
  )),
  data TEXT,
  request_id TEXT,
  lease TEXT,
  lease_until INTEGER,
  model INTEGER NOT NULL DEFAULT 0 CHECK(model IN (0,1)),
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL,
  CHECK ((status IN ('cancelled','acked','expired')) = (data IS NULL)),
  CHECK ((status = 'running') = (lease IS NOT NULL AND lease_until IS NOT NULL))
);

-- statement-breakpoint
CREATE UNIQUE INDEX investigation_active ON investigations(actor)
  WHERE status IN ('ready','running','unknown');

-- statement-breakpoint
CREATE INDEX investigation_expiry ON investigations(expires);
