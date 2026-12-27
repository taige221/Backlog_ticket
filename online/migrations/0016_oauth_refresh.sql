-- Existing sessions keep their original expiry and cookie-only access token.
-- The encrypted token pair requires the original HttpOnly cookie as well as the Worker key.
ALTER TABLE oauth_sessions ADD COLUMN token_box TEXT;
ALTER TABLE oauth_sessions ADD COLUMN refresh_until INTEGER NOT NULL DEFAULT 0;
