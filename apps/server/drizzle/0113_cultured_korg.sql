CREATE TABLE IF NOT EXISTS `pull_request_link_cutover` (
	`id` integer PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pull_request_link_generation` (
	`id` integer PRIMARY KEY NOT NULL,
	`generation` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `pull_request_watches` (
	`instance` text PRIMARY KEY NOT NULL,
	`thread_id` text NOT NULL,
	`number` integer NOT NULL,
	`repository` text NOT NULL,
	`until` text NOT NULL,
	`started_at` text NOT NULL,
	`ended_reason` text,
	`pending_notices` text DEFAULT '[]' NOT NULL,
	`notice_claim` text,
	FOREIGN KEY (`thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `messages` ADD `pull_request_wake` text;--> statement-breakpoint
ALTER TABLE `thread_pull_requests` ADD `repository` text;--> statement-breakpoint
ALTER TABLE `thread_pull_requests` ADD `source` text;--> statement-breakpoint
ALTER TABLE `thread_pull_requests` ADD `linked_at` text;--> statement-breakpoint
ALTER TABLE `thread_pull_requests` ADD `head_repository` text;--> statement-breakpoint
ALTER TABLE `thread_pull_requests` ADD `head_branch` text;--> statement-breakpoint
ALTER TABLE `thread_pull_requests` ADD `base_branch` text;--> statement-breakpoint
ALTER TABLE `thread_pull_requests` ADD `link_generation` integer;--> statement-breakpoint
ALTER TABLE `thread_pull_requests` ADD `unlinking` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE thread_pull_requests SET link_generation = rowid;
--> statement-breakpoint
INSERT INTO pull_request_link_generation (id, generation)
SELECT 1, coalesce(max(link_generation), 0) FROM thread_pull_requests;
--> statement-breakpoint
UPDATE thread_pull_requests SET repository = lower(substr(url, 20, instr(substr(url, 20), '/pull/') - 1))
WHERE url LIKE 'https://github.com/%/%/pull/%' AND instr(substr(url, 20), '/pull/') > 0;
