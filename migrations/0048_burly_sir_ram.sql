ALTER TABLE `wf_run_step` ADD `tool_error_count` integer;--> statement-breakpoint
CREATE INDEX `wf_run_step_tool_errors_idx` ON `wf_run_step` (`run_id`) WHERE "wf_run_step"."tool_error_count" > 0;--> statement-breakpoint
-- Backfill: count the failed tool calls already recorded in agent transcripts.
-- Only rows whose meta mentions an error are written (cheap on a large table);
-- every other pre-existing row keeps NULL, which the rollup sums as 0.
UPDATE `wf_run_step` SET `tool_error_count` = (
  SELECT count(*) FROM json_each(`wf_run_step`.`meta`, '$.steps') AS s, json_each(s.value, '$.toolCalls') AS t
  WHERE json_extract(t.value, '$.error') IS NOT NULL
) WHERE `node_kind` = 'agent' AND `meta` LIKE '%"error":%' AND json_type(`meta`, '$.steps') = 'array';
