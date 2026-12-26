CREATE TABLE `send_quota_daily` (
	`id` varchar(191) NOT NULL,
	`day` varchar(191) NOT NULL,
	`scope` varchar(64) NOT NULL,
	`subject_id` varchar(191) NOT NULL DEFAULT '',
	`count` bigint NOT NULL DEFAULT 0,
	`updated_at` bigint NOT NULL,
	CONSTRAINT `send_quota_daily_id` PRIMARY KEY(`id`),
	CONSTRAINT `send_quota_daily_day_scope_subject_idx` UNIQUE(`day`,`scope`,`subject_id`)
);
--> statement-breakpoint
CREATE INDEX `send_quota_daily_day_idx` ON `send_quota_daily` (`day`);
