UPDATE thread_pull_requests SET repository = lower(substr(url, 20, instr(substr(url, 20), '/pull/') - 1))
WHERE repository IS NULL AND url LIKE 'https://github.com/%/%/pull/%' AND instr(substr(url, 20), '/pull/') > 0;
--> statement-breakpoint
UPDATE thread_pull_requests SET source = 'imported' WHERE source IS NULL;
--> statement-breakpoint
UPDATE thread_pull_requests SET link_generation = rowid + (SELECT generation FROM pull_request_link_generation WHERE id = 1)
WHERE link_generation IS NULL;
--> statement-breakpoint
UPDATE pull_request_link_generation SET generation = max(generation, coalesce((SELECT max(link_generation) FROM thread_pull_requests), 0)) WHERE id = 1;
--> statement-breakpoint
CREATE TRIGGER pr_links_ignore_unresolved_insert
BEFORE INSERT ON thread_pull_requests WHEN NEW.repository IS NULL
BEGIN SELECT RAISE(IGNORE); END;
