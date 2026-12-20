CREATE TABLE "completions" (
	"release_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"release_number" integer NOT NULL,
	"kind" text NOT NULL,
	"completion" integer NOT NULL,
	"count" integer NOT NULL,
	"checksum" text NOT NULL,
	"key_reason" text NOT NULL,
	"valid" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "normalisations" (
	"exam_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"release_id" uuid NOT NULL,
	"parameters" jsonb NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "normalisations_exam_id_version_pk" PRIMARY KEY("exam_id","version")
);
--> statement-breakpoint
CREATE TABLE "people" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"number" bigint NOT NULL,
	"dob" date NOT NULL,
	"posts" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "posts" (
	"exam_id" uuid NOT NULL,
	"code" text NOT NULL,
	"title" text NOT NULL,
	"department" text NOT NULL,
	"vacancies" integer NOT NULL,
	CONSTRAINT "posts_exam_id_code_pk" PRIMARY KEY("exam_id","code")
);
--> statement-breakpoint
CREATE TABLE "revision_rows" (
	"revision_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"number" bigint NOT NULL,
	"rank" integer NOT NULL,
	"marks" text NOT NULL,
	"post" text,
	"score" jsonb NOT NULL,
	CONSTRAINT "revision_rows_revision_id_application_id_pk" PRIMARY KEY("revision_id","application_id"),
	CONSTRAINT "one_rank_each" UNIQUE("revision_id","rank")
);
--> statement-breakpoint
CREATE TABLE "revisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"number" integer,
	"status" text DEFAULT 'draft' NOT NULL,
	"release_id" uuid NOT NULL,
	"key_release" integer NOT NULL,
	"completion" integer NOT NULL,
	"normalisation_version" integer NOT NULL,
	"reason" text NOT NULL,
	"candidates" integer NOT NULL,
	"checksum" text NOT NULL,
	"log_up_to" bigint NOT NULL,
	"posts_used" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"publish_at" timestamp with time zone,
	"proposed_by" text,
	"approved_by" text,
	"loaded" boolean DEFAULT false NOT NULL,
	"late_alerted" boolean DEFAULT false NOT NULL,
	CONSTRAINT "revision_number" UNIQUE("exam_id","number")
);
--> statement-breakpoint
CREATE TABLE "score_log" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"release_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"score" jsonb
);
--> statement-breakpoint
ALTER TABLE "revision_rows" ADD CONSTRAINT "revision_rows_revision_id_revisions_id_fk" FOREIGN KEY ("revision_id") REFERENCES "public"."revisions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "people_exam" ON "people" USING btree ("exam_id");--> statement-breakpoint
CREATE INDEX "revisions_status" ON "revisions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "score_log_release" ON "score_log" USING btree ("release_id","application_id");