-- Plan 3.27: whether pycal.org's package data lists the repo. NULL until it is first checked,
-- and for the website repos, which are not packages.
ALTER TABLE gate_repos ADD COLUMN in_packages INTEGER CHECK (in_packages IN (0, 1));
