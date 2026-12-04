CREATE TABLE `aiTaggingBatches` (
	`id` text PRIMARY KEY NOT NULL,
	`userId` text NOT NULL REFERENCES `user`(`id`) ON DELETE cascade,
	`bookmarkId` text NOT NULL REFERENCES `bookmarks`(`id`) ON DELETE cascade,
	`status` text DEFAULT 'pending' NOT NULL,
	`trigger` text DEFAULT 'auto' NOT NULL,
	`attempt` integer DEFAULT 1 NOT NULL,
	`retryOfBatchId` text REFERENCES `aiTaggingBatches`(`id`) ON DELETE set null,
	`suggestedTags` text DEFAULT '[]' NOT NULL,
	`appliedTagIds` text DEFAULT '[]' NOT NULL,
	`error` text,
	`totalTokens` integer,
	`model` text,
	`jobId` text,
	`createdAt` integer NOT NULL,
	`startedAt` integer,
	`completedAt` integer
);
--> statement-breakpoint
CREATE INDEX `aiTaggingBatches_user_created_idx` ON `aiTaggingBatches` (`userId`,`createdAt`);
--> statement-breakpoint
CREATE INDEX `aiTaggingBatches_bookmark_created_idx` ON `aiTaggingBatches` (`bookmarkId`,`createdAt`);
--> statement-breakpoint
CREATE INDEX `aiTaggingBatches_status_idx` ON `aiTaggingBatches` (`status`);
--> statement-breakpoint
ALTER TABLE `tagsOnBookmarks` ADD `batchId` text REFERENCES `aiTaggingBatches`(`id`) ON DELETE set null;
