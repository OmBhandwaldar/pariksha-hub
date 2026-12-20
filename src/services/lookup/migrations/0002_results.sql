CREATE TABLE "result_people" (
	"application_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"number" integer NOT NULL,
	"dob" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_revisions" (
	"revision_id" text PRIMARY KEY NOT NULL,
	"exam_id" text NOT NULL,
	"number" integer,
	"publish_at" timestamp with time zone,
	"reason" text,
	"count" integer,
	"checksum" text,
	"key_release" integer,
	"normalisation_version" integer,
	"parameters" jsonb,
	"state" text DEFAULT 'loading' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "result_rows" (
	"revision_id" text NOT NULL,
	"application_id" text NOT NULL,
	"rank" integer NOT NULL,
	"marks" text NOT NULL,
	"post" text,
	"post_title" text,
	"department" text,
	"score" jsonb NOT NULL,
	"selection_code" text,
	CONSTRAINT "result_rows_revision_id_application_id_pk" PRIMARY KEY("revision_id","application_id"),
	CONSTRAINT "result_rows_selection_code_unique" UNIQUE("selection_code")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "result_people_number" ON "result_people" USING btree ("exam_id","number");--> statement-breakpoint
CREATE INDEX "result_revisions_exam" ON "result_revisions" USING btree ("exam_id");