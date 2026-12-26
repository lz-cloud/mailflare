CREATE TABLE `send_quota_daily` (
	`id` text PRIMARY KEY NOT NULL,
	`day` text NOT NULL,
	`scope` text NOT NULL,
	`subject_id` text DEFAULT '' NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `send_quota_daily_day_scope_subject_idx` ON `send_quota_daily` (`day`,`scope`,`subject_id`);--> statement-breakpoint
CREATE INDEX `send_quota_daily_day_idx` ON `send_quota_daily` (`day`);
