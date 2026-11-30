CREATE TABLE `wf_insight` (
	`id` text PRIMARY KEY NOT NULL,
	`prompt` text NOT NULL,
	`expected_output` text,
	`created_by_user_id` text,
	`created_by_label` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`archived_at` integer
);
--> statement-breakpoint
CREATE INDEX `wf_insight_created_idx` ON `wf_insight` (`created_at`);