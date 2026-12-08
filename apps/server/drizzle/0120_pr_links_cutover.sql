INSERT INTO thread_pull_requests (thread_id, number, state, observed_at)
SELECT id, pr_number, 'unresolved', strftime('%Y-%m-%dT%H:%M:%fZ', 'now') FROM threads
WHERE pr_number IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM thread_pull_requests WHERE thread_id = threads.id
);
--> statement-breakpoint
INSERT OR IGNORE INTO pull_request_link_cutover (id) VALUES (1);
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS pr_links_ignore_legacy_insert
BEFORE INSERT ON thread_pull_requests WHEN NEW.source IS NULL
BEGIN SELECT RAISE(IGNORE); END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS pr_links_ignore_legacy_delete
BEFORE DELETE ON thread_pull_requests
WHEN OLD.unlinking = 0 AND EXISTS (SELECT 1 FROM threads WHERE id = OLD.thread_id)
BEGIN SELECT RAISE(IGNORE); END;
--> statement-breakpoint
INSERT INTO `mcode_schema_compatibility` (`id`, `floor_when`, `raised_by`) VALUES (1, 1796638863028, '0120_pr_links_cutover') ON CONFLICT(`id`) DO UPDATE SET `floor_when` = max(`floor_when`, excluded.`floor_when`), `raised_by` = CASE WHEN excluded.`floor_when` > `floor_when` THEN excluded.`raised_by` ELSE `raised_by` END;
