CREATE TABLE "card_exams" (
	"exam_id" uuid PRIMARY KEY NOT NULL,
	"started" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cards" (
	"application_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"exam_id" uuid NOT NULL,
	"seat_version" integer NOT NULL,
	"photo_version" integer NOT NULL,
	"status" text NOT NULL,
	"token" text,
	"object_key" text,
	"queued_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone,
	CONSTRAINT "cards_application_id_version_pk" PRIMARY KEY("application_id","version"),
	CONSTRAINT "cards_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "holders" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"application_no" text,
	"name" text,
	"photo_key" text,
	"photo_version" integer DEFAULT 0 NOT NULL,
	"centre" text,
	"centre_name" text,
	"district" text,
	"shift" integer,
	"seat_version" integer DEFAULT 0 NOT NULL,
	"last_card_version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cards" ADD CONSTRAINT "cards_application_id_holders_application_id_fk" FOREIGN KEY ("application_id") REFERENCES "public"."holders"("application_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "one_ready_card" ON "cards" USING btree ("application_id") WHERE status = 'ready';--> statement-breakpoint
CREATE UNIQUE INDEX "one_queued_card" ON "cards" USING btree ("application_id") WHERE status = 'queued';--> statement-breakpoint
CREATE INDEX "cards_exam" ON "cards" USING btree ("exam_id","status");--> statement-breakpoint
CREATE INDEX "holders_exam" ON "holders" USING btree ("exam_id");