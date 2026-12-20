CREATE TABLE "fees" (
	"id" uuid PRIMARY KEY NOT NULL,
	"purpose" text NOT NULL,
	"reference_id" uuid NOT NULL,
	"exam_id" uuid NOT NULL,
	"application_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"pay_by" timestamp with time zone NOT NULL,
	"refund_when_paid" boolean DEFAULT false NOT NULL,
	CONSTRAINT "one_fee_per_reference" UNIQUE("purpose","reference_id")
);
--> statement-breakpoint
CREATE TABLE "orders" (
	"id" uuid PRIMARY KEY NOT NULL,
	"fee_id" uuid NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"counted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"paid_at" timestamp with time zone,
	"failed_sources" text[] DEFAULT '{}' NOT NULL,
	"first_failed_at" timestamp with time zone,
	"disagreement" text,
	"next_check_at" timestamp with time zone NOT NULL,
	"checks" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"order_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"done_at" timestamp with time zone,
	CONSTRAINT "one_refund_per_order" UNIQUE("order_id")
);
--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_fee_id_fees_id_fk" FOREIGN KEY ("fee_id") REFERENCES "public"."fees"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "fees_exam" ON "fees" USING btree ("exam_id");--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_order_per_fee" ON "orders" USING btree ("fee_id") WHERE status = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "one_counted_payment_per_fee" ON "orders" USING btree ("fee_id") WHERE counted;--> statement-breakpoint
CREATE INDEX "orders_to_check" ON "orders" USING btree ("next_check_at") WHERE status = 'open';