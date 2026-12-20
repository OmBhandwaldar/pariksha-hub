CREATE TABLE "objection_windows" (
	"exam_id" uuid PRIMARY KEY NOT NULL,
	"closes_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"claim" text NOT NULL,
	"payment" text DEFAULT 'awaiting' NOT NULL,
	"decision" text,
	"decision_reason" text,
	"refunded" boolean DEFAULT false NOT NULL,
	"filed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "one_objection_per_question" UNIQUE("application_id","question")
);
--> statement-breakpoint
CREATE INDEX "objections_question" ON "objections" USING btree ("exam_id","shift","question");