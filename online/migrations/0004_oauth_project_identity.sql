CREATE TRIGGER protect_backlog_project_id
BEFORE UPDATE OF backlog_project_id ON projects
WHEN NEW.backlog_project_id IS NOT OLD.backlog_project_id
  AND EXISTS (SELECT 1 FROM grants WHERE project_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'Remove project grants before changing the Backlog project ID');
END;
