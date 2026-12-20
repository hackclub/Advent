CREATE TABLE "airtable_submissions" (
	"key" text PRIMARY KEY NOT NULL,
	"record_id" text NOT NULL,
	"hash" text NOT NULL,
	"screenshot_url" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
