import { relations, sql } from "drizzle-orm";
import {
	boolean,
	check,
	date,
	index,
	pgEnum,
	pgTable,
	smallint,
	text,
	time,
	timestamp,
	unique,
} from "drizzle-orm/pg-core";
import { GRADES } from "../../shared/grade";
import { PARTICIPATION_STATUSES } from "../../shared/participation-status";
import { SLOT_KINDS } from "../../shared/schedule-template";
import { USER_ROLES } from "../../shared/user-role";

// 値の一覧は画面と共通にするため shared/user-role.ts に置いている
export const userRole = pgEnum("userRole", USER_ROLES);
// 値の一覧は画面と共通にするため shared/grade.ts に置いている
export const grade = pgEnum("grade", GRADES);
export const seminarDayStatus = pgEnum("seminarDayStatus", ["open", "closed"]);
// 値の一覧は画面と共通にするため shared/schedule-template.ts に置いている
export const slotKind = pgEnum("slotKind", SLOT_KINDS);
export const reservationStatus = pgEnum("reservationStatus", [
	"reserved",
	"done",
]);
// 値の一覧は画面と共通にするため shared/participation-status.ts に置いている。
// 参加者一覧の並び順に宣言の順を使うため、値の順を変えない
export const participationStatus = pgEnum(
	"participationStatus",
	PARTICIPATION_STATUSES,
);

// users / sessions / accounts / verifications は better-auth が読み書きするテーブル。
// 列と外部キーは better-auth の標準の定義に合わせる。そのため sessions / accounts の外部キーは
// db.md の「すべて RESTRICT」の例外で、better-auth の標準どおり CASCADE にする（db.md「削除時の挙動」）。
// ただし日時は db.md に合わせて timestamp with time zone にする
const timestamptz = () => timestamp({ withTimezone: true });

export const users = pgTable("users", {
	id: text().primaryKey(),
	name: text().notNull(),
	email: text().notNull().unique(),
	emailVerified: boolean().notNull().default(false),
	image: text(),
	createdAt: timestamptz().notNull().defaultNow(),
	updatedAt: timestamptz().notNull().defaultNow(),
	// ここから下はアプリで追加した列
	role: userRole().notNull().default("student"),
	// 先生とプロフィール登録前は NULL
	grade: grade(),
	// プロフィール登録前は NULL
	displayName: text(),
	isEnrolled: boolean().notNull().default(true),
});

export const sessions = pgTable(
	"sessions",
	{
		id: text().primaryKey(),
		expiresAt: timestamptz().notNull(),
		token: text().notNull().unique(),
		createdAt: timestamptz().notNull().defaultNow(),
		updatedAt: timestamptz().notNull().defaultNow(),
		ipAddress: text(),
		userAgent: text(),
		userId: text()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
	},
	(table) => [index("sessions_userId_idx").on(table.userId)],
);

export const accounts = pgTable(
	"accounts",
	{
		id: text().primaryKey(),
		accountId: text().notNull(),
		providerId: text().notNull(),
		userId: text()
			.notNull()
			.references(() => users.id, { onDelete: "cascade" }),
		accessToken: text(),
		refreshToken: text(),
		idToken: text(),
		accessTokenExpiresAt: timestamptz(),
		refreshTokenExpiresAt: timestamptz(),
		scope: text(),
		password: text(),
		createdAt: timestamptz().notNull().defaultNow(),
		updatedAt: timestamptz().notNull().defaultNow(),
	},
	(table) => [index("accounts_userId_idx").on(table.userId)],
);

export const verifications = pgTable(
	"verifications",
	{
		id: text().primaryKey(),
		identifier: text().notNull(),
		value: text().notNull(),
		expiresAt: timestamptz().notNull(),
		createdAt: timestamptz().notNull().defaultNow(),
		updatedAt: timestamptz().notNull().defaultNow(),
	},
	(table) => [index("verifications_identifier_idx").on(table.identifier)],
);

// 開催日。休止日も status = closed の行で表す
export const seminarDays = pgTable("seminarDays", {
	id: text().primaryKey(),
	// Cron はこの UNIQUE を使い、同じ日付を二重に作らない（services/seminar-day.ts）
	date: date().notNull().unique(),
	status: seminarDayStatus().notNull().default("open"),
	closedReason: text(),
});

// 同じ日に同じ開始時刻の枠を2つ作らせない UNIQUE 制約の名前。
// 枠の編集（services/slot.ts）が、この制約の違反を「開始時刻がぶつかった」と見分けるために名前を使う。
// Drizzle が付ける既定の名前と同じだが、既定に任せず明示する（既定の付け方が変わっても見分け方がずれないように）
export const SLOTS_START_TIME_UNIQUE = "slots_seminarDayId_startTime_unique";

// 枠（スプシの1行に相当）。時間割（shared/schedule-template.ts）から作り、管理者が日ごとに編集できる。
// 列の型を変えるときは、services/seminar-day.ts の jsonb_to_recordset の型も合わせて直す
export const slots = pgTable(
	"slots",
	{
		id: text().primaryKey(),
		seminarDayId: text()
			.notNull()
			.references(() => seminarDays.id, { onDelete: "restrict" }),
		period: smallint().notNull(),
		startTime: time().notNull(),
		endTime: time().notNull(),
		kind: slotKind().notNull(),
	},
	// 開始 < 終了は、API の入力の検証（shared/schemas.ts の slotInputSchema）を通らない書き込みでも守るため CHECK でも確かめる
	(table) => [
		unique(SLOTS_START_TIME_UNIQUE).on(table.seminarDayId, table.startTime),
		check(
			"slots_startTime_endTime_check",
			sql`${table.startTime} < ${table.endTime}`,
		),
	],
);

// 予約。実施済み（done）も残し、発表回数は userId のある done の件数で数える。取消は行を物理削除する。
// ログインできない人（ゲスト）の予約も同じ表に入れる（Issue #58）。別の表にすると、普通の予約とゲストの予約が
// 同じ枠に1つずつ入れられ、slotId の UNIQUE で二重予約を防げないため。
// ゲストの予約は userId を持たないので、userId で数える発表回数・マイページには、条件を足さなくても入らない
export const reservations = pgTable(
	"reservations",
	{
		id: text().primaryKey(),
		// 二重予約は、確認してから入れるのではなくこの UNIQUE で防ぐ（確認と登録の間に別の予約が割り込めないように）
		slotId: text()
			.notNull()
			.unique()
			.references(() => slots.id, { onDelete: "restrict" }),
		// ゲストの予約では NULL（下の CHECK で、guestName とどちらか一方だけにする）
		userId: text().references(() => users.id, { onDelete: "restrict" }),
		guestName: text(),
		// ゲストの予約を入れた人。誰が入れたかを DB で追えるようにするため記録する（画面には出さない）。
		// 作成者を userId に入れないのは、admin が入れたゲストの「済」が admin の発表回数に数えられるため
		createdById: text().references(() => users.id, { onDelete: "restrict" }),
		status: reservationStatus().notNull().default("reserved"),
		createdAt: timestamptz().notNull().defaultNow(),
		// DB のトリガーは使わず、Drizzle で更新するときに今の時刻を入れる
		updatedAt: timestamptz()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [
		// 予約者は、ログインできる人（userId）かゲスト（guestName）のどちらか一方だけ
		check(
			"reservations_userId_guestName_check",
			sql`(${table.userId} is null) <> (${table.guestName} is null)`,
		),
		// 作成者はゲストの予約にだけ入れる。普通の予約にも入れると、userId と同じ値を二重に持つことになるため
		check(
			"reservations_guestName_createdById_check",
			sql`(${table.guestName} is null) = (${table.createdById} is null)`,
		),
	],
);

// 全体連絡。金曜の日付ごとに書き、表示期間中はトップに出す（設計メモ「全体連絡」）
export const announcements = pgTable(
	"announcements",
	{
		id: text().primaryKey(),
		// 連絡を書く日（金曜だけ）。開催日の行（seminarDays）には紐づけない。
		// 開催日の行は Cron が4週分しか作らないため、紐づけると何か月も先の行事の連絡を前もって書けない（2026-11-30, Issue #53 で決定）
		date: date().notNull(),
		authorId: text()
			.notNull()
			.references(() => users.id, { onDelete: "restrict" }),
		body: text().notNull(),
		// 空なら、作成日（日本時間）と連絡の日付の7日前の遅いほうから表示する（services/announcement.ts）
		displayFrom: date(),
		// 空なら連絡の日付まで表示する
		displayUntil: date(),
		// 表示を始める日の判断に使うため、記録するだけの時刻と違い、API の現在時刻（now）を入れる（testing.md「現在時刻」）
		createdAt: timestamptz().notNull().defaultNow(),
		updatedAt: timestamptz()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	// API の入力の検証（shared/schemas.ts）を通らない書き込みでも、期間が逆になった行を残さないため。
	// 片方が NULL のときは比較の結果も NULL になり、CHECK を通る
	(table) => [
		check(
			"announcements_displayFrom_displayUntil_check",
			sql`${table.displayFrom} <= ${table.displayUntil}`,
		),
		// 金曜だけ。API の入力の検証（shared/schemas.ts の isFriday）を通らない書き込みでも、金曜以外の連絡を残さないため。
		// isodow は月曜=1〜日曜=7 で、タイムゾーンを持たない date から決まる
		check(
			"announcements_date_friday_check",
			sql`extract(isodow from ${table.date}) = 5`,
		),
	],
);

// 日別の表の予定（会議など。Issue #59）。開催日の時間帯に入れ、重なる枠の横に全員に出す。
// 全体連絡と違い、日付ではなく開催日の行に紐づける。行の無い日の予定を入れられないことを外部キーで DB に守らせるため
// （行の無い先の日に入れるときは、開催日と枠も一緒に作る。services/day-event.ts。Issue #66）。
// 同じ日の予定どうしの時間帯の重なりは許す（防ぐには EXCLUDE 制約と btree_gist が要り、Drizzle のスキーマで書けないため。2026-12-14, Issue #59 で決定）
export const dayEvents = pgTable(
	"dayEvents",
	{
		id: text().primaryKey(),
		seminarDayId: text()
			.notNull()
			.references(() => seminarDays.id, { onDelete: "restrict" }),
		startTime: time().notNull(),
		endTime: time().notNull(),
		title: text().notNull(),
		// 空欄は NULL（学会の任意項目と同じ。shared/schemas.ts の emptyToNull）
		memo: text(),
		// 重なる枠を閉じる（新しい予約を受け付けない）予定か（Issue #60）。枠の行（slots）は書き換えず、予約のたびに
		// 「閉じる予定と時間帯が重なるか」で決める（services/reservation.ts の isSlotClosedByEvent）。
		// 枠の種類を書き換えると、予定を消す・「閉じない」に変える・時間帯を変えるときに、ほかの閉じる予定がまだ重なるかを
		// 数え直して戻す処理が要り、数え直しを誤ると枠が開いたまま・閉じたままになるため。
		// 既定値を false にするのは、#59 で入れた今ある予定を「閉じる」にすると、閉じた枠に予約が残る状態ができるため
		// （画面で新しく入れるときは初めから「閉じる」を選んでおく）
		isClosingSlots: boolean().notNull().default(false),
		authorId: text()
			.notNull()
			.references(() => users.id, { onDelete: "restrict" }),
		createdAt: timestamptz().notNull().defaultNow(),
		updatedAt: timestamptz()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	// API の入力の検証（shared/schemas.ts）を通らない書き込みでも、開始と終了が逆の行を残さないため（slots と同じ）。
	// 逆の行はどの枠にも重ならず、日別の表の「枠の外の予定」に出続けてしまう
	(table) => [
		check(
			"dayEvents_startTime_endTime_check",
			sql`${table.startTime} < ${table.endTime}`,
		),
		// 日別の表（routes/days.ts）は開くたびに、その日の予定だけを seminarDayId で探すため。
		// 無いと、予定がたまるほど過去の日の分まで毎回すべて読むことになる
		index("dayEvents_seminarDayId_idx").on(table.seminarDayId),
	],
);

// 同じ年度に学年更新を2回させない UNIQUE 制約の名前。
// 学年更新（services/grade-promotion.ts）が、この制約の違反を「実行済み」と見分けるために名前を使う（SLOTS_START_TIME_UNIQUE と同じ理由で明示する）
export const GRADE_PROMOTIONS_ACADEMIC_YEAR_UNIQUE =
	"gradePromotions_academicYear_unique";

// 学年更新の記録。2回実行すると全員の学年が2つ上がるため、この UNIQUE で防ぐ
export const gradePromotions = pgTable("gradePromotions", {
	id: text().primaryKey(),
	// 更新後の年度（2027年4月の更新なら 2027）
	academicYear: smallint()
		.notNull()
		.unique(GRADE_PROMOTIONS_ACADEMIC_YEAR_UNIQUE),
	executedById: text()
		.notNull()
		.references(() => users.id, { onDelete: "restrict" }),
	executedAt: timestamptz().notNull().defaultNow(),
});

// 学会の登録・編集とシリーズの作成（services/conference.ts）が、この2つの制約の違反を「同じ名前がある」と見分けるために名前を使う。
// 既定に任せず明示する（SLOTS_START_TIME_UNIQUE と同じ理由）
export const CONFERENCE_SERIES_NAME_UNIQUE = "conferenceSeries_name_unique";
export const CONFERENCES_TITLE_UNIQUE = "conferences_title_unique";

// 同じ人が同じ学会に2回参加させない UNIQUE 制約の名前。
// 参加の表明（services/conference-participant.ts）が、この制約の違反を「参加済み」と見分けるために名前を使う
export const CONFERENCE_PARTICIPANTS_USER_UNIQUE =
	"conferenceParticipants_conferenceId_userId_unique";

// 学会シリーズ（親学会。DEIM、IEEE iCast など）。年ごとの開催は conferences に持つ（設計メモ db-conferences.md）
export const conferenceSeries = pgTable("conferenceSeries", {
	id: text().primaryKey(),
	name: text().notNull().unique(CONFERENCE_SERIES_NAME_UNIQUE),
});

// 学会の開催1回（DEIM 2027 など）。締切・開催日は「日付」と「自由記述の補足」で持つ（日付が決まっていない学会もあるため）
export const conferences = pgTable(
	"conferences",
	{
		id: text().primaryKey(),
		seriesId: text()
			.notNull()
			.references(() => conferenceSeries.id, { onDelete: "restrict" }),
		title: text().notNull().unique(CONFERENCES_TITLE_UNIQUE),
		venue: text(),
		url: text(),
		// 代表の締切。受付中の判定と並べ替えに使う（services/conference.ts）
		submissionDeadline: date(),
		submissionNote: text(),
		startDate: date(),
		endDate: date(),
		scheduleNote: text(),
		description: text(),
		note: text(),
		createdAt: timestamptz().notNull().defaultNow(),
		// 画面に「最終更新」として表示する。$onUpdate は Drizzle で更新したときだけ効くため、
		// 手で UPDATE するときは "updatedAt" = now() も一緒に書く（設計メモ db-conferences.md「7. 手で insert するときの例」）
		updatedAt: timestamptz()
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	// API の入力の検証を通らない書き込み（手での insert など）でも、開催日が逆になった行を残さないため。
	// 片方が NULL のときは比較の結果も NULL になり、CHECK を通る
	(table) => [
		check(
			"conferences_startDate_endDate_check",
			sql`${table.startDate} <= ${table.endDate}`,
		),
	],
);

// 学会への参加（users と conferences の中間テーブル）。取消は行を物理削除する
export const conferenceParticipants = pgTable(
	"conferenceParticipants",
	{
		id: text().primaryKey(),
		conferenceId: text()
			.notNull()
			.references(() => conferences.id, { onDelete: "restrict" }),
		userId: text()
			.notNull()
			.references(() => users.id, { onDelete: "restrict" }),
		status: participationStatus().notNull(),
	},
	// 同じ人が同じ学会に2行持たない。参加の表明（#19）は、確認してから入れるのではなくこの UNIQUE で防ぐ
	(table) => [
		unique(CONFERENCE_PARTICIPANTS_USER_UNIQUE).on(
			table.conferenceId,
			table.userId,
		),
	],
);

// better-auth の joins（auth.ts）が、セッションとユーザーなどを1回の問い合わせでまとめて取るために使う。
// DB の外部キーは上の references で作っており、relations はクエリの組み立てにだけ使う（マイグレーションには影響しない）
export const usersRelations = relations(users, ({ many }) => ({
	sessions: many(sessions),
	accounts: many(accounts),
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
	user: one(users, { fields: [sessions.userId], references: [users.id] }),
}));

export const accountsRelations = relations(accounts, ({ one }) => ({
	user: one(users, { fields: [accounts.userId], references: [users.id] }),
}));
