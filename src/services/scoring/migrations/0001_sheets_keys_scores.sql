CREATE TABLE "attendance" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"present" boolean NOT NULL,
	"recorded_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "batch_items" (
	"batch_id" uuid NOT NULL,
	"serial" text NOT NULL,
	"sha256" text NOT NULL,
	"received" boolean DEFAULT false NOT NULL,
	CONSTRAINT "batch_items_batch_id_serial_pk" PRIMARY KEY("batch_id","serial")
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"hub" text NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "batch_name" UNIQUE("exam_id","hub","name")
);
--> statement-breakpoint
CREATE TABLE "key_releases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"kind" text NOT NULL,
	"shifts" jsonb NOT NULL,
	"reason" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"previous_id" uuid,
	"status" text DEFAULT 'scoring' NOT NULL,
	"completions" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "release_number" UNIQUE("exam_id","number")
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"sheet_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"image_key" text NOT NULL,
	"image_sha" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution" text,
	"resolved_by" text,
	"opened_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"sheet_id" uuid NOT NULL,
	"release_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"shift" integer NOT NULL,
	"quarters" integer NOT NULL,
	"wrong" integer NOT NULL,
	"voided" boolean DEFAULT false NOT NULL,
	"changes" jsonb NOT NULL,
	CONSTRAINT "one_score_per_sheet_and_key" PRIMARY KEY("sheet_id","release_id")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"serial" text NOT NULL,
	"sha256" text NOT NULL,
	"object_key" text NOT NULL,
	"status" text DEFAULT 'uploaded' NOT NULL,
	"application_id" uuid,
	"shift" integer,
	"answers" text,
	"read_by" text,
	"uploaded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "one_row_per_physical_sheet" UNIQUE("exam_id","serial")
);
--> statement-breakpoint
CREATE TABLE "takers" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"number" bigint,
	"shift" integer,
	"seat_version" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "batch_items" ADD CONSTRAINT "batch_items_batch_id_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_sheet_id_sheets_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."sheets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_sheet_id_sheets_id_fk" FOREIGN KEY ("sheet_id") REFERENCES "public"."sheets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scores" ADD CONSTRAINT "scores_release_id_key_releases_id_fk" FOREIGN KEY ("release_id") REFERENCES "public"."key_releases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attendance_exam" ON "attendance" USING btree ("exam_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_review" ON "reviews" USING btree ("sheet_id","reason","image_sha") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "reviews_exam" ON "reviews" USING btree ("exam_id","status");--> statement-breakpoint
CREATE INDEX "scores_release" ON "scores" USING btree ("release_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_sheet_per_candidate" ON "sheets" USING btree ("application_id") WHERE status in ('awaiting_attendance', 'accepted', 'marked_absent');--> statement-breakpoint
CREATE INDEX "sheets_exam" ON "sheets" USING btree ("exam_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "taker_number" ON "takers" USING btree ("exam_id","number");--> statement-breakpoint
CREATE INDEX "takers_exam" ON "takers" USING btree ("exam_id");