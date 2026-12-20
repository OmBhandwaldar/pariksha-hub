CREATE TABLE "broadcasts" (
	"exam_id" uuid PRIMARY KEY NOT NULL,
	"text" text NOT NULL,
	"total" integer NOT NULL,
	"done" integer DEFAULT 0 NOT NULL,
	"cursor" uuid
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"application_id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"application_no" text NOT NULL,
	"phone" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"notification_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"sent_at" timestamp with time zone,
	"sent_real_at" timestamp with time zone,
	CONSTRAINT "one_delivery_per_channel" UNIQUE("notification_id","channel")
);
--> statement-breakpoint
CREATE TABLE "department_alerts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"department" text NOT NULL,
	"revision" integer NOT NULL,
	"body" jsonb NOT NULL,
	"status" text DEFAULT 'waiting' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "one_alert_per_revision" UNIQUE("exam_id","department","revision")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"exam_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"key" text NOT NULL,
	"text" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"delivered_at" timestamp with time zone,
	CONSTRAINT "notifications_key_unique" UNIQUE("key")
);
--> statement-breakpoint
ALTER TABLE "deliveries" ADD CONSTRAINT "deliveries_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notifications"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "contacts_exam" ON "contacts" USING btree ("exam_id","application_id");--> statement-breakpoint
CREATE INDEX "deliveries_waiting" ON "deliveries" USING btree ("sent_at") WHERE status in ('sending', 'sent');--> statement-breakpoint
CREATE INDEX "alerts_due" ON "department_alerts" USING btree ("next_attempt_at") WHERE status = 'waiting';--> statement-breakpoint
CREATE INDEX "notifications_exam" ON "notifications" USING btree ("exam_id","kind","status");--> statement-breakpoint
CREATE INDEX "notifications_person" ON "notifications" USING btree ("application_id");