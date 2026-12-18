ALTER TABLE `position_states` ADD COLUMN `prev_stop` real;
--> statement-breakpoint
ALTER TABLE `position_states` ADD COLUMN `stop_changed_on` text;
