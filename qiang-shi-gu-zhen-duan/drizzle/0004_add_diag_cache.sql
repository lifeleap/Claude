CREATE TABLE `diag_cache` (
	`key` text PRIMARY KEY NOT NULL,
	`asof` text NOT NULL,
	`payload` text NOT NULL,
	`updated_at` integer NOT NULL
);
