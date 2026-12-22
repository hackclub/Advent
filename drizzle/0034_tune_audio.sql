ALTER TABLE "missions" ADD COLUMN "ask_audio" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "audio_url" text;