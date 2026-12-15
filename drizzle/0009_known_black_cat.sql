CREATE TABLE "dayEvents" (
	"id" text PRIMARY KEY NOT NULL,
	"seminarDayId" text NOT NULL,
	"startTime" time NOT NULL,
	"endTime" time NOT NULL,
	"title" text NOT NULL,
	"memo" text,
	"authorId" text NOT NULL,
	"createdAt" timestamp with time zone DEFAULT now() NOT NULL,
	"updatedAt" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dayEvents_startTime_endTime_check" CHECK ("dayEvents"."startTime" < "dayEvents"."endTime")
);
--> statement-breakpoint
ALTER TABLE "dayEvents" ADD CONSTRAINT "dayEvents_seminarDayId_seminarDays_id_fk" FOREIGN KEY ("seminarDayId") REFERENCES "public"."seminarDays"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "dayEvents" ADD CONSTRAINT "dayEvents_authorId_users_id_fk" FOREIGN KEY ("authorId") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;