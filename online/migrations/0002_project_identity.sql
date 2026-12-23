-- A change of Backlog site or key is a different authorization target.
CREATE TRIGGER IF NOT EXISTS protect_granted_project
BEFORE UPDATE OF id, site, project_key ON projects
WHEN (NEW.id <> OLD.id OR NEW.site <> OLD.site OR NEW.project_key <> OLD.project_key)
  AND EXISTS (SELECT 1 FROM grants WHERE project_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'Remove project grants before changing its identity');
END;
