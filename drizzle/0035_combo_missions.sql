ALTER TABLE "missions" ADD COLUMN "combo" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "project_kinds" text[];--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "printables_url" text;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "itch_url" text;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "bot_channel_url" text;