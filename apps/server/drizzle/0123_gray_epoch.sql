CREATE TABLE IF NOT EXISTS `startup_action_fixes` (
	`id` text PRIMARY KEY NOT NULL,
	`parent_thread_id` text NOT NULL,
	`fix_thread_id` text,
	`client_request_id` text NOT NULL,
	`target` text NOT NULL,
	`action_id` text NOT NULL,
	`setup_attempt_id` text,
	`action_run_id` text,
	`state` text NOT NULL,
	`stop_cause` text,
	`follow_up` text,
	`revision` integer DEFAULT 0 NOT NULL,
	`created_at` text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
	`ended_at` text,
	FOREIGN KEY (`parent_thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`fix_thread_id`) REFERENCES `threads`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "startup_action_fixes_state" CHECK("startup_action_fixes"."state" IN ('running', 'completed', 'failed', 'stopped')),
	CONSTRAINT "startup_action_fixes_stop_cause" CHECK("startup_action_fixes"."stop_cause" IS NULL OR "startup_action_fixes"."stop_cause" IN ('user', 'continued', 'thread-deleted')),
	CONSTRAINT "startup_action_fixes_follow_up" CHECK("startup_action_fixes"."follow_up" IS NULL OR "startup_action_fixes"."follow_up" IN ('pending', 'done')),
	CONSTRAINT "startup_action_fixes_completed" CHECK(("startup_action_fixes"."state" = 'completed') = ("startup_action_fixes"."follow_up" IS NOT NULL)),
	CONSTRAINT "startup_action_fixes_running" CHECK(("startup_action_fixes"."state" = 'running') = ("startup_action_fixes"."ended_at" IS NULL)),
	CONSTRAINT "startup_action_fixes_target" CHECK(("startup_action_fixes"."target" = 'setup' AND "startup_action_fixes"."setup_attempt_id" IS NOT NULL AND "startup_action_fixes"."action_run_id" IS NULL) OR ("startup_action_fixes"."target" = 'action' AND "startup_action_fixes"."action_run_id" IS NOT NULL AND "startup_action_fixes"."setup_attempt_id" IS NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_startup_action_fixes_active` ON `startup_action_fixes` (`parent_thread_id`) WHERE "startup_action_fixes"."state" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_startup_action_fixes_thread` ON `startup_action_fixes` (`fix_thread_id`);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS `idx_startup_action_fixes_request` ON `startup_action_fixes` (`parent_thread_id`,`client_request_id`);
--> statement-breakpoint
INSERT INTO `mcode_schema_compatibility` (`id`, `floor_when`, `raised_by`) VALUES (1, 1796730772195, '0123_gray_epoch') ON CONFLICT(`id`) DO UPDATE SET `floor_when` = max(`floor_when`, excluded.`floor_when`), `raised_by` = CASE WHEN excluded.`floor_when` > `floor_when` THEN excluded.`raised_by` ELSE `raised_by` END;
