CREATE TABLE "card_status" (
	"application_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"seat_version" integer DEFAULT 0 NOT NULL,
	"queued_version" integer DEFAULT 0 NOT NULL,
	"ready_version" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issued_cards" (
	"token" text PRIMARY KEY NOT NULL,
	"application_id" text NOT NULL,
	"version" integer NOT NULL,
	"seat_version" integer NOT NULL,
	"object_key" text NOT NULL
);
--> statement-breakpoint
CREATE INDEX "card_status_exam" ON "card_status" USING btree ("exam_id");--> statement-breakpoint
CREATE INDEX "issued_cards_application" ON "issued_cards" USING btree ("application_id","version");