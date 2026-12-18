-- Fresh databases never had these runtime-created ownership tables.
CREATE TABLE IF NOT EXISTS dev_replay_projects (workspace_id TEXT PRIMARY KEY);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS dev_replay_threads (thread_id TEXT PRIMARY KEY, fixture_id TEXT NOT NULL);
--> statement-breakpoint
-- Remove replay data before its ownership markers disappear, preserving ordinary work in mixed workspaces.
DELETE FROM delegated_tasks WHERE json_type(plan_json, '$.replay') IS NOT NULL;
--> statement-breakpoint
DELETE FROM canonical_collaboration_actions
WHERE source_thread_id IN (SELECT thread_id FROM dev_replay_threads)
   OR target_thread_id IN (SELECT thread_id FROM dev_replay_threads);
--> statement-breakpoint
DELETE FROM threads WHERE id IN (SELECT thread_id FROM dev_replay_threads);
--> statement-breakpoint
DELETE FROM workspaces
WHERE id IN (SELECT workspace_id FROM dev_replay_projects)
  AND NOT EXISTS (SELECT 1 FROM threads WHERE workspace_id = workspaces.id);
--> statement-breakpoint
DROP TABLE IF EXISTS dev_replay_threads;
--> statement-breakpoint
DROP TABLE IF EXISTS dev_replay_families;
--> statement-breakpoint
DROP TABLE IF EXISTS dev_replay_projects;
--> statement-breakpoint
INSERT INTO `mcode_schema_compatibility` (`id`, `floor_when`, `raised_by`) VALUES (1, 1796730772195, '0126_remove_synthetic_replay') ON CONFLICT(`id`) DO UPDATE SET `floor_when` = max(`floor_when`, excluded.`floor_when`), `raised_by` = CASE WHEN excluded.`floor_when` > `floor_when` THEN excluded.`raised_by` ELSE `raised_by` END;
