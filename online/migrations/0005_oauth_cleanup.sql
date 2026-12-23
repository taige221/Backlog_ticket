-- Keep expired claims out of the Worker response. Bound each cleanup using the expiry index.
CREATE TRIGGER cleanup_oauth_sessions
AFTER INSERT ON oauth_sessions
WHEN NEW.session_hash IS NULL AND NEW.expires_at > unixepoch()
BEGIN
  DELETE FROM oauth_sessions WHERE rowid IN (
    SELECT rowid FROM oauth_sessions WHERE expires_at <= unixepoch() ORDER BY expires_at LIMIT 64
  );
END;
