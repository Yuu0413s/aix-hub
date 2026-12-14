-- ログインできない人（ゲスト）の予約を reservations に入れられるようにする（Issue #58）。
-- drizzle-kit が作った文を、順番を変えずに1つの DO ブロックにまとめた。
--
-- テストが使う neon-http の migrate（tests/helpers/test-db.ts）は、文ごとに確定し、すべて終わってから適用の記録を残す。
-- 文を分けると、途中で失敗したときに半端な状態が残り、記録も無いため、次の実行で「列がすでにある」で失敗し続ける。そのため、
-- - 全体を1つの文（DO ブロック）にし、途中で失敗したらすべて取り消されるようにする
-- - 本体が終わったあと、記録を残す前に失敗したときのため、guestName がもうあれば何もしない（もう一度実行しても同じ結果になる）
-- 既存の予約はすべて userId を持つため、2つの CHECK は既存の行で失敗しない
DO $$
BEGIN
	IF NOT EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'public' AND table_name = 'reservations' AND column_name = 'guestName'
	) THEN
		ALTER TABLE "reservations" ALTER COLUMN "userId" DROP NOT NULL;
		ALTER TABLE "reservations" ADD COLUMN "guestName" text;
		ALTER TABLE "reservations" ADD COLUMN "createdById" text;
		ALTER TABLE "reservations" ADD CONSTRAINT "reservations_createdById_users_id_fk" FOREIGN KEY ("createdById") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;
		ALTER TABLE "reservations" ADD CONSTRAINT "reservations_userId_guestName_check" CHECK (("reservations"."userId" is null) <> ("reservations"."guestName" is null));
		ALTER TABLE "reservations" ADD CONSTRAINT "reservations_guestName_createdById_check" CHECK (("reservations"."guestName" is null) = ("reservations"."createdById" is null));
	END IF;
END $$;
