-- Plan 3.26, 4.4: every public PyCalendar repo in PyCal Gate's installation is registered,
-- so a repo's row says whether it is public, and holds its contributing guide from
-- pycal.org's package data. The existing rows are public repos, so the default is right.
ALTER TABLE gate_repos ADD COLUMN public INTEGER NOT NULL DEFAULT 1 CHECK (public IN (0, 1));
ALTER TABLE gate_repos ADD COLUMN guide_url TEXT CHECK (guide_url IS NULL OR guide_url LIKE 'https://%');
-- A private repo's gate stays off, whatever writes its modes.
CREATE TRIGGER gate_modes_public_ins BEFORE INSERT ON gate_modes
WHEN (SELECT public FROM gate_repos WHERE repo_id = NEW.repo_id) = 0
 AND (NEW.mode <> 'off' OR NEW.comment_gate <> 'off')
BEGIN SELECT RAISE(ABORT, 'private repo: gate stays off'); END;
CREATE TRIGGER gate_modes_public_upd BEFORE UPDATE ON gate_modes
WHEN (SELECT public FROM gate_repos WHERE repo_id = NEW.repo_id) = 0
 AND (NEW.mode <> 'off' OR NEW.comment_gate <> 'off')
BEGIN SELECT RAISE(ABORT, 'private repo: gate stays off'); END;
