-- Plan 3.30: after an admin's data is deleted, which GitHub account used a pid for admin
-- actions, until keep_until. Purged daily.
CREATE TABLE admin_links (
  pid           TEXT PRIMARY KEY,
  github_id     INTEGER NOT NULL,
  last_admin_at TEXT NOT NULL,
  keep_until    TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  CHECK (keep_until > last_admin_at)
);
CREATE INDEX admin_links_github ON admin_links (github_id);
