-- Plan 3.31: what the Code of Conduct process needs on top of 0001's bans table.
-- confirmed_at: when a second admin confirmed; the end and the appeal window count from it.
ALTER TABLE bans ADD COLUMN confirmed_at TEXT;
ALTER TABLE bans ADD COLUMN appeal_received_at TEXT;
-- Which BAN_PEPPER made id_mac: a short hash of the secret, never the secret.
ALTER TABLE bans ADD COLUMN pepper_id TEXT;

CREATE TRIGGER bans_shape_ins BEFORE INSERT ON bans
WHEN (NEW.confirmed_at IS NULL) <> (NEW.confirmed_by_pid IS NULL)
  OR NEW.case_ref NOT GLOB 'CASE-[0-9][0-9][0-9][0-9]-[0-9][0-9][0-9]*'
  OR NEW.pepper_id IS NULL
BEGIN SELECT RAISE(ABORT, 'bans: confirmation pair, case_ref or pepper_id'); END;

CREATE TRIGGER bans_shape_upd BEFORE UPDATE ON bans
WHEN (NEW.confirmed_at IS NULL) <> (NEW.confirmed_by_pid IS NULL)
  OR NEW.case_ref NOT GLOB 'CASE-[0-9][0-9][0-9][0-9]-[0-9][0-9][0-9]*'
  OR NEW.pepper_id IS NULL
BEGIN SELECT RAISE(ABORT, 'bans: confirmation pair, case_ref or pepper_id'); END;
