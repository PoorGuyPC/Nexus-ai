-- Scope installed plugins to the owning user. Legacy rows keep user_id NULL and
-- are no longer listed or mutable by anyone (routes always filter user_id = ?).
ALTER TABLE plugins ADD COLUMN user_id TEXT;
CREATE INDEX IF NOT EXISTS idx_plugins_user ON plugins(user_id);
