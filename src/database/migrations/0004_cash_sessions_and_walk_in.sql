CREATE TYPE "public"."cash_session_status" AS ENUM('OPEN', 'CLOSED');--> statement-breakpoint
CREATE TYPE "public"."order_type" AS ENUM('TAB', 'SALE', 'BUYBACK');--> statement-breakpoint
ALTER TYPE "public"."audit_entity" ADD VALUE 'CASH_SESSION';--> statement-breakpoint
CREATE TABLE "cash_sessions" (
	"id" text PRIMARY KEY NOT NULL,
	"code" integer GENERATED ALWAYS AS IDENTITY (sequence name "cash_sessions_code_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"status" "cash_session_status" DEFAULT 'OPEN' NOT NULL,
	"opened_by_id" text NOT NULL,
	"opening_cash" integer NOT NULL,
	"notes" text,
	"cash_closing_id" text,
	"opened_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp,
	CONSTRAINT "cash_sessions_code_unique" UNIQUE("code"),
	CONSTRAINT "cash_sessions_cash_closing_id_unique" UNIQUE("cash_closing_id")
);
--> statement-breakpoint
ALTER TABLE "orders" ALTER COLUMN "client_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "type" "order_type" DEFAULT 'TAB' NOT NULL;--> statement-breakpoint
ALTER TABLE "cash_sessions" ADD CONSTRAINT "cash_sessions_opened_by_id_users_id_fk" FOREIGN KEY ("opened_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "cash_sessions" ADD CONSTRAINT "cash_sessions_cash_closing_id_cash_closings_id_fk" FOREIGN KEY ("cash_closing_id") REFERENCES "public"."cash_closings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "cash_sessions_open_unique" ON "cash_sessions" USING btree ("status") WHERE "cash_sessions"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "orders_type_idx" ON "orders" USING btree ("type");--> statement-breakpoint
ALTER TABLE "orders" ADD CONSTRAINT "orders_client_by_type" CHECK (("orders"."type" = 'TAB') = ("orders"."client_id" is not null));