-- Plan 3.22, 2.2 and addendum A: github_ops.payload now holds a login and a GitHub id
-- while an op is queued; they are removed when it is confirmed or cancelled, and a failed
-- op keeps them until it's purged, for a manual retry. The 0001 column comment ("ids,
-- slugs, counts and fixed strings only") is frozen and no longer complete.

-- Each delivery PyCal Gate acted on, so a redelivery is never counted or acted on twice.
CREATE TABLE gate_deliveries (
  delivery_id TEXT PRIMARY KEY,           -- X-GitHub-Delivery GUID; no personal data
  received_at TEXT NOT NULL
);
CREATE INDEX gate_deliveries_received ON gate_deliveries (received_at);

-- Each new item the gate saw and what it decided. Repo id and number are public.
CREATE TABLE gate_items (
  repo_id  INTEGER NOT NULL,
  kind     TEXT    NOT NULL CHECK (kind IN ('issue', 'pr', 'discussion')),
  number   INTEGER NOT NULL,
  outcome  TEXT    NOT NULL CHECK (outcome IN
             ('compliant', 'observed', 'closed', 'overridden', 'skipped_transfer')),
  seen_at  TEXT    NOT NULL,
  PRIMARY KEY (repo_id, kind, number)
);
CREATE INDEX gate_items_seen ON gate_items (seen_at);

-- destructive-ok: unused since 3.20 (re-agreeing is always instant)
DELETE FROM settings WHERE key = 'auto_restore_days';
