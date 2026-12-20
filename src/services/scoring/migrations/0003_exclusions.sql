CREATE TABLE "exclusions" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"proposed_by" text NOT NULL,
	"approved_by" text
);
--> statement-breakpoint
CREATE INDEX "exclusions_exam" ON "exclusions" USING btree ("exam_id");