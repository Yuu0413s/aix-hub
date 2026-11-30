-- 連絡を開催日の行（seminarDayId）から切り離し、日付（date）を持たせる（Issue #53）。
-- drizzle-kit が作る SQL は NOT NULL の列をいきなり足すため、連絡が1件でもあると失敗する。
-- 「列を足す → 紐づいていた開催日の日付を写す → 必須にする → seminarDayId を消す」の順に手で直した
ALTER TABLE "announcements" ADD COLUMN "date" date;--> statement-breakpoint
UPDATE "announcements" SET "date" = "seminarDays"."date" FROM "seminarDays" WHERE "seminarDays"."id" = "announcements"."seminarDayId";--> statement-breakpoint
ALTER TABLE "announcements" ALTER COLUMN "date" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "announcements" DROP CONSTRAINT "announcements_seminarDayId_seminarDays_id_fk";--> statement-breakpoint
ALTER TABLE "announcements" DROP COLUMN "seminarDayId";--> statement-breakpoint
ALTER TABLE "announcements" ADD CONSTRAINT "announcements_date_friday_check" CHECK (extract(isodow from "announcements"."date") = 5);
