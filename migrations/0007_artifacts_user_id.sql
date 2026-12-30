-- Scope artifacts to the owning user. The MCP create_artifact tool saves rows here, and until now any
-- signed-in user could read every artifact. Legacy rows keep user_id NULL and are no longer listed.
ALTER TABLE artifacts ADD COLUMN user_id TEXT;
CREATE INDEX IF NOT EXISTS idx_artifacts_user ON artifacts(user_id);
