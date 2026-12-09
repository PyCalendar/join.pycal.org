-- join.pycal.org schema, as of plan revision 3.14.
-- Privacy rule: a GitHub numeric id is kept long-term only in `subjects`.
-- Everything else refers to people by `subjects.id` or by `pid`.

-- People ---------------------------------------------------------------

CREATE TABLE subjects (
  id         INTEGER PRIMARY KEY,
  github_id  INTEGER NOT NULL UNIQUE,
  user_key   BLOB NOT NULL,             -- 32 random bytes; deleting the row crypto-shreds pid
  pid        TEXT NOT NULL UNIQUE,      -- hex HMAC-SHA256(user_key, 'pid-v1')
  created_at TEXT NOT NULL
);

-- Short-lived. Logging in alone creates no subject.
CREATE TABLE sessions (
  sid_hash   TEXT PRIMARY KEY,          -- sha256(sid)
  github_id  INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- Signed documents ----------------------------------------------------

CREATE TABLE document_versions (
  id               INTEGER PRIMARY KEY,
  doc_id           TEXT NOT NULL CHECK (doc_id IN ('coc', 'ai-policy', 'contributor-terms')),
  version          INTEGER NOT NULL,
  source_repo      TEXT NOT NULL,
  source_path      TEXT NOT NULL,
  source_commit    TEXT NOT NULL,
  content_sha256   TEXT NOT NULL,       -- of the stored html: what was shown and signed
  html             TEXT NOT NULL,
  min_read_seconds INTEGER NOT NULL,    -- shown as "about N minutes to read"; not a check
  material         INTEGER NOT NULL CHECK (material IN (0, 1)), -- 1: people re-sign; version 1 always is
  resign_deadline  TEXT,                -- material versions after the first: published_at + resign_days
  projects_sha256  TEXT,                -- project and guide list shown with contributor-terms
  published_at     TEXT NOT NULL,
  published_by_pid TEXT NOT NULL,
  UNIQUE (doc_id, version),
  CHECK ((doc_id = 'contributor-terms') = (projects_sha256 IS NOT NULL)),
  CHECK (version > 1 OR material = 1),
  CHECK ((resign_deadline IS NOT NULL) = (material = 1 AND version > 1))
);

CREATE TABLE signatures (
  id             INTEGER PRIMARY KEY,
  subject_id     INTEGER NOT NULL REFERENCES subjects (id) ON DELETE CASCADE,
  doc_version_id INTEGER NOT NULL REFERENCES document_versions (id),
  signed_at      TEXT NOT NULL,
  method         TEXT NOT NULL DEFAULT 'clickwrap-v1',
  UNIQUE (subject_id, doc_version_id)
);

-- Membership ------------------------------------------------------------
-- Joining is instant on the checkbox plus signatures (3.12): no applications,
-- no review queue, no signals.

-- One membership for every PCE project (3.7). No GitHub role (3.6).
CREATE TABLE memberships (
  subject_id     INTEGER PRIMARY KEY REFERENCES subjects (id) ON DELETE CASCADE,
  state          TEXT NOT NULL CHECK (state IN
                   ('active', 'resign_required', 'grace', 'removed', 'left')),
  state_since    TEXT NOT NULL,
  deadline_at    TEXT,
  removed_reason TEXT CHECK (removed_reason IN ('lapsed', 'revoked', 'conduct')),
  CHECK ((state = 'removed') = (removed_reason IS NOT NULL))
);

-- Survives erasure. Only a MAC of the GitHub id is kept.
CREATE TABLE bans (
  id_mac           TEXT PRIMARY KEY,    -- HMAC(BAN_PEPPER, github_id)
  basis            TEXT NOT NULL CHECK (basis IN ('coc', 'ai_policy')),
  clause           TEXT NOT NULL,
  ladder_level     INTEGER NOT NULL CHECK (ladder_level IN (3, 4)),
  case_ref         TEXT NOT NULL,
  conduct_date     TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  expires_at       TEXT,
  created_by_pid   TEXT NOT NULL,
  confirmed_by_pid TEXT,
  appeal_until     TEXT NOT NULL,
  appeal_outcome   TEXT CHECK (appeal_outcome IN ('upheld', 'reduced', 'lifted')),
  CHECK (ladder_level = 4 OR expires_at IS NOT NULL),
  CHECK (confirmed_by_pid IS NULL OR confirmed_by_pid <> created_by_pid)
);

CREATE TABLE throttle (
  key          TEXT NOT NULL,           -- 'post:<github_id>'
  window_start TEXT NOT NULL,
  count        INTEGER NOT NULL,
  PRIMARY KEY (key, window_start)
);

-- Outbox: notifications, gate actions and reopen-on-join. No access changes (3.6).
-- A reopen exists only as an op here and is removed once done (3.12).
CREATE TABLE github_ops (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (kind IN
                  ('comment', 'delete_comment', 'matrix_send', 'gate_action', 'reopen')),
  subject_id    INTEGER REFERENCES subjects (id) ON DELETE CASCADE,
  payload       TEXT NOT NULL,          -- ids, slugs, counts and fixed strings only
  status        TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'confirmed', 'failed')),
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_at       TEXT NOT NULL,
  first_sent_at TEXT,
  confirmed_at  TEXT,
  result_ref    TEXT,                   -- Matrix event_id or GitHub comment id
  last_error    TEXT,                   -- HTTP status and error code only
  created_at    TEXT NOT NULL
);
CREATE INDEX github_ops_due ON github_ops (status, next_at);

-- Gate ----------------------------------------------------------------
-- The bot allowlist lives in config.ts (default + per repo), not here.

CREATE TABLE gate_repos (
  repo_id            INTEGER PRIMARY KEY,               -- GitHub numeric repo id
  full_name          TEXT    NOT NULL UNIQUE,           -- display; refreshed by reconcile
  installation_id    INTEGER NOT NULL,
  outside            INTEGER NOT NULL DEFAULT 0 CHECK (outside IN (0, 1)),
  consent_ref        TEXT,                              -- URL of the repo admin's written consent
  consent_checked_at TEXT,                              -- role_name admin check (F28)
  reopen_on_join     INTEGER NOT NULL DEFAULT 0 CHECK (reopen_on_join IN (0, 1)),
  updated_at         TEXT    NOT NULL,
  CHECK ((consent_ref IS NULL) = (consent_checked_at IS NULL)),
  CHECK (outside = 0 OR consent_ref IS NOT NULL)
);

CREATE TABLE gate_modes (
  repo_id        INTEGER NOT NULL REFERENCES gate_repos (repo_id),
  kind           TEXT    NOT NULL CHECK (kind IN ('issue', 'pr', 'discussion')),
  mode           TEXT    NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'observe', 'enforce')),
  enforce_since  TEXT,                                  -- ISO 8601 UTC, set on each switch to enforce
  comment_gate   TEXT    NOT NULL DEFAULT 'off' CHECK (comment_gate IN ('off', 'hide', 'delete')),
  consented      INTEGER NOT NULL DEFAULT 0 CHECK (consented IN (0, 1)),  -- outside repos: kind named in consent
  updated_at     TEXT    NOT NULL,
  PRIMARY KEY (repo_id, kind),
  CHECK (mode <> 'enforce' OR enforce_since IS NOT NULL)
);

CREATE TRIGGER gate_modes_consent_ins BEFORE INSERT ON gate_modes
WHEN (SELECT outside FROM gate_repos WHERE repo_id = NEW.repo_id) = 1
 AND (NEW.mode <> 'off' OR NEW.comment_gate <> 'off') AND NEW.consented = 0
BEGIN
  SELECT RAISE(ABORT, 'outside repo: kind not covered by consent');
END;

CREATE TRIGGER gate_modes_consent_upd BEFORE UPDATE ON gate_modes
WHEN (SELECT outside FROM gate_repos WHERE repo_id = NEW.repo_id) = 1
 AND (NEW.mode <> 'off' OR NEW.comment_gate <> 'off') AND NEW.consented = 0
BEGIN
  SELECT RAISE(ABORT, 'outside repo: kind not covered by consent');
END;

-- Repo id and number are public.
CREATE TABLE gate_commented (
  repo_id      INTEGER NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('issue', 'pr', 'discussion')),
  number       INTEGER NOT NULL,
  commented_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, kind, number)
);

-- Who already got a comment_gate reply, without storing non-members' ids.
CREATE TABLE gate_comment_replies (
  k          TEXT PRIMARY KEY,           -- hex HMAC-SHA256(GATE_KEY, 'gcr-v1|repo_id|kind|number|author_id')
  created_at TEXT NOT NULL
);

CREATE TABLE gate_daily (
  day      TEXT    NOT NULL,             -- YYYY-MM-DD UTC
  repo_id  INTEGER NOT NULL,
  kind     TEXT    NOT NULL CHECK (kind IN ('issue', 'pr', 'discussion')),
  subject  TEXT    NOT NULL CHECK (subject IN ('item', 'comment')),
  outcome  TEXT    NOT NULL CHECK (outcome IN (
             'compliant', 'observed', 'closed', 'missed_caught', 'skipped_transfer',
             'reopened_on_join', 'reopen_skipped', 'hidden', 'deleted')),
  n        INTEGER NOT NULL DEFAULT 0 CHECK (n >= 0),
  PRIMARY KEY (day, repo_id, kind, subject, outcome)
);

-- No ids, ever.
-- increment: INSERT INTO honeypot_daily (day, hits) VALUES (?1, 1)
--            ON CONFLICT (day) DO UPDATE SET hits = hits + 1;
CREATE TABLE honeypot_daily (
  day  TEXT    PRIMARY KEY,              -- YYYY-MM-DD UTC
  hits INTEGER NOT NULL DEFAULT 0 CHECK (hits >= 0)
);

CREATE TABLE webhook_daily (
  day       TEXT NOT NULL,               -- YYYY-MM-DD UTC
  app       TEXT NOT NULL CHECK (app IN ('join', 'gate')),
  events    INTEGER NOT NULL DEFAULT 0,
  max_bytes INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, app)
);

-- Settings ------------------------------------------------------------

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO settings (key, value) VALUES
  ('resign_days', '30'),
  ('grace_days', '7'),
  ('auto_restore_days', '180'),
  ('webhook_daily_alert', '20000');

-- Audit log: hash-chained, append-only ---------------------------------
-- The triggers make the log tamper-evident, not tamper-proof. The daily
-- anchor commit to the public join-audit-anchors repo is the real witness.

CREATE TABLE audit_log (
  seq       INTEGER PRIMARY KEY,
  ts        TEXT NOT NULL,
  actor     TEXT NOT NULL,              -- 'pid:<hex>' | 'system' | 'github'
  action    TEXT NOT NULL,
  subject   TEXT,                       -- pid
  data      TEXT NOT NULL,              -- canonical JSON, codes and ids only
  prev_hash TEXT NOT NULL UNIQUE,
  hash      TEXT NOT NULL UNIQUE
);

CREATE TRIGGER audit_chain BEFORE INSERT ON audit_log
WHEN NEW.seq <> COALESCE((SELECT MAX(seq) FROM audit_log), 0) + 1
  OR NEW.prev_hash <> COALESCE((SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1), 'genesis-v1')
BEGIN
  SELECT RAISE(ABORT, 'audit chain violation');
END;

CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TABLE anchors (
  date       TEXT PRIMARY KEY,
  seq        INTEGER NOT NULL,
  head_hash  TEXT NOT NULL,
  commit_sha TEXT NOT NULL
);

CREATE TRIGGER anchors_no_update BEFORE UPDATE ON anchors
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER anchors_no_delete BEFORE DELETE ON anchors
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER document_versions_no_update BEFORE UPDATE ON document_versions
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;

CREATE TRIGGER document_versions_no_delete BEFORE DELETE ON document_versions
BEGIN
  SELECT RAISE(ABORT, 'append-only');
END;
