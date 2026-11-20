ALTER TABLE `projects` ADD `manualSync` boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE `projects` MODIFY COLUMN `status` enum('draft','ready','analyzing','timeline_ready','rendering','completed','failed','manual_sync_ready') NOT NULL DEFAULT 'draft';