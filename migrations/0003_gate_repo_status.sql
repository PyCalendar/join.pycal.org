-- Plan 3.25, 3.4: where each repo stands, so reading the repos no longer scans the audit
-- log. The gate.installation_changed rows stay as the history.
ALTER TABLE gate_repos ADD COLUMN status TEXT NOT NULL DEFAULT 'installed'
  CHECK (status IN ('installed', 'suspended', 'removed'));
-- Backfill from the newest gate.installation_changed row per repo (the query storedRepos used).
UPDATE gate_repos SET status = (
  SELECT CASE json_extract(a.data, '$.action')
           WHEN 'suspend' THEN 'suspended' WHEN 'deleted' THEN 'removed'
           WHEN 'removed' THEN 'removed' ELSE 'installed' END
  FROM audit_log a, json_each(a.data, '$.repo_ids') j
  WHERE a.action = 'gate.installation_changed' AND j.value = gate_repos.repo_id
  ORDER BY a.seq DESC LIMIT 1)
WHERE EXISTS (SELECT 1 FROM audit_log a, json_each(a.data, '$.repo_ids') j
              WHERE a.action = 'gate.installation_changed' AND j.value = gate_repos.repo_id);
