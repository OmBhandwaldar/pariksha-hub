CREATE TABLE "candidates" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"number" bigint NOT NULL,
	"need" text NOT NULL,
	"districts" text[] NOT NULL,
	"submitted_at" timestamp with time zone NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"centre" text,
	"shift" integer,
	"seat_version" integer DEFAULT 0 NOT NULL,
	"outside_preference" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"exam_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"district" text NOT NULL,
	CONSTRAINT "centres_exam_id_code_pk" PRIMARY KEY("exam_id","code")
);
--> statement-breakpoint
CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"seed" integer NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"input_key" text,
	"input_checksum" text,
	"result_checksum" text,
	"placed" integer,
	"unplaced" integer,
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "seats" (
	"exam_id" uuid NOT NULL,
	"centre" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_no" integer NOT NULL,
	"kind" text NOT NULL,
	"lost" boolean DEFAULT false NOT NULL,
	"application_id" uuid,
	CONSTRAINT "seats_exam_id_centre_shift_seat_no_pk" PRIMARY KEY("exam_id","centre","shift","seat_no")
);
--> statement-breakpoint
CREATE INDEX "candidates_exam" ON "candidates" USING btree ("exam_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "one_seat_per_candidate" ON "seats" USING btree ("application_id") WHERE application_id is not null;