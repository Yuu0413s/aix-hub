-- 連絡を開催日の行（seminarDayId）から切り離し、日付（date）を持たせる（Issue #53）。
-- drizzle-kit が作る SQL は NOT NULL の列をいきなり足すため、連絡が1件でもあると失敗する。
-- 「列を足す → 紐づいていた開催日の日付を写す → 必須にする → seminarDayId を消す」の順に手で直した。
--
-- テストが使う neon-http の migrate（tests/helpers/test-db.ts）は、文ごとに確定し、すべて終わってから適用の記録を残す。
-- 文を分けると、途中で失敗したときに半端な状態が残り、記録も無いため、次の実行で同じ文から失敗し続ける。そのため、
-- - 全体を1つの文（DO ブロック）にし、途中で失敗したらすべて取り消されるようにする
-- - 本体が終わったあと、記録を残す前に失敗したときのため、seminarDayId がもう無ければ何もしない（もう一度実行しても同じ結果になる）
-- 金曜でない連絡があると最後の CHECK の追加で失敗し、全体が取り消されて元のまま残る（本番の開催日は金曜だけのため、ふだんは起きない）
DO $$
BEGIN
	IF EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'announcements' AND column_name = 'seminarDayId'
	) THEN
		ALTER TABLE "announcements" ADD COLUMN "date" date;
		UPDATE "announcements" SET "date" = "seminarDays"."date" FROM "seminarDays" WHERE "seminarDays"."id" = "announcements"."seminarDayId";
		ALTER TABLE "announcements" ALTER COLUMN "date" SET NOT NULL;
		ALTER TABLE "announcements" DROP CONSTRAINT "announcements_seminarDayId_seminarDays_id_fk";
		ALTER TABLE "announcements" DROP COLUMN "seminarDayId";
		ALTER TABLE "announcements" ADD CONSTRAINT "announcements_date_friday_check" CHECK (extract(isodow from "announcements"."date") = 5);
	END IF;
END $$;
