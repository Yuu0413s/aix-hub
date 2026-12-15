import { and, eq, type SQL, sql } from "drizzle-orm";
import { tokyoDate } from "../../shared/date";
import type { Db } from "../db/client";
import { createId } from "../db/id";
import { dayEvents, seminarDays } from "../db/schema";
import type { Actor } from "./actor";

// 予定を「編集できるか」「削除できるか」の条件は、ここの SQL にだけ書き、
// 書き込み（UPDATE / DELETE）と日別の表（routes/days.ts の isEditable / isDeletable）の両方で使う。
// 別々に書くと、画面のボタンと API がずれて「押せるのに 409」になるため（services/announcement.ts と同じ理由）

// actor が予定を削除できるか。admin は全員分、それ以外は自分が入れた分だけ。
// 入れた本人は、あとで役割が student に変わっても自分の分を直せる（全体連絡と同じ。2026-12-15, Issue #59 で決定）。
// 削除は日を問わない（誤って入れた予定を、過去の日・休止日でも消せるようにするため）。編集できる人もこれで決める
export function isDayEventDeletableBy(actor: Actor): SQL {
	if (actor.role === "admin") {
		return sql`true`;
	}
	return sql`(${dayEvents.authorId} = ${actor.id})`;
}

// 予定の日が、編集できる日か（予定を入れられる日と同じく、今日以降で休止でない日）。過去の予定を書き換えないため。
// UPDATE では seminarDays を結合できないため、副問い合わせで開催日の行を読む（日別の表の SELECT でも同じ形で使う）。
// Drizzle の exists() は sql で書いた文を括弧で囲まず、構文エラーになるため、exists (...) を直接書く（services/reservation.ts と同じ）
export function isDayEventDayEditable(today: string): SQL {
	return sql`(exists (
		select 1 from ${seminarDays}
		where ${seminarDays.id} = ${dayEvents.seminarDayId} and ${seminarDays.status} = 'open' and ${seminarDays.date} >= ${today}::date
	))`;
}

export type DayEventInput = {
	// HH:MM（shared/schemas.ts で確かめる）
	startTime: string;
	endTime: string;
	title: string;
	memo: string | null;
};

export type CreateDayEventResult =
	| { ok: true; id: string }
	| {
			ok: false;
			reason:
				| "SEMINAR_DAY_PAST"
				| "SEMINAR_DAY_NOT_FOUND"
				| "SEMINAR_DAY_CLOSED";
	  };

export async function createDayEvent(
	db: Db,
	{
		date,
		input,
		authorId,
		now,
	}: { date: string; input: DayEventInput; authorId: string; now: Date },
): Promise<CreateDayEventResult> {
	// 引数の値どうしを比べるだけで DB は見ないため、確かめてから書き込むまでの間に結果が変わることはない
	// （services/seminar-day.ts の updateSeminarDayStatus と同じ）。DB の current_date で比べないのは、DB のタイムゾーン（UTC）で
	// 日付が決まり、日本時間の 0〜9 時に1日ずれるため
	if (date < tokyoDate(now)) {
		return { ok: false, reason: "SEMINAR_DAY_PAST" };
	}

	// 「開催中か確かめてから入れる」2段階にすると、間に休止が入れるため、開催中の行を選んで入れる1文の INSERT にする。
	// 予約（services/reservation.ts）と違い FOR SHARE のロックは掛けない。休止と同時に来て予定が休止日に残っても、
	// 休止しても予定を残す決まり（2026-12-14, Issue #59 で決定）で許している状態と同じで、壊れた状態にならないため
	const [inserted, found] = await db.batch([
		db
			.insert(dayEvents)
			// select のビルダーで渡し、Drizzle に「キーの名前と順番が dayEvents の列と同じか」を確かめさせる（services/reservation.ts と同じ理由）。
			// そのため、既定値のある列も省略せずに選ぶ。値の型は、INSERT ... SELECT では列の型から決まらず text になるため、time は明示する
			.select((qb) =>
				qb
					.select({
						id: sql<string>`${createId()}`.as("id"),
						seminarDayId: seminarDays.id,
						startTime: sql<string>`${input.startTime}::time`.as("startTime"),
						endTime: sql<string>`${input.endTime}::time`.as("endTime"),
						title: sql<string>`${input.title}::text`.as("title"),
						memo: sql<string | null>`${input.memo}::text`.as("memo"),
						authorId: sql<string>`${authorId}::text`.as("authorId"),
						createdAt: sql<Date>`now()`.as("createdAt"),
						updatedAt: sql<Date>`now()`.as("updatedAt"),
					})
					.from(seminarDays)
					.where(
						and(eq(seminarDays.date, date), eq(seminarDays.status, "open")),
					),
			)
			.returning({ id: dayEvents.id }),
		// 入らなかったときの理由を調べる。batch は READ COMMITTED のため、INSERT とは別の時点を読む。
		// 理由は応答の文言を分けるためだけに使い、入れるかどうかの判断には使わない
		db
			.select({ status: seminarDays.status })
			.from(seminarDays)
			.where(eq(seminarDays.date, date)),
	]);

	const created = inserted[0];
	if (created) {
		return { ok: true, id: created.id };
	}
	if (found.length === 0) {
		return { ok: false, reason: "SEMINAR_DAY_NOT_FOUND" };
	}
	// 行が休止なら休止。INSERT のあとに再開が確定して open に見えるときも、INSERT の時点では休止だったとみなして同じ理由を返す
	return { ok: false, reason: "SEMINAR_DAY_CLOSED" };
}

export type UpdateDayEventResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "DAY_EVENT_NOT_FOUND"
				| "FORBIDDEN"
				| "SEMINAR_DAY_PAST"
				| "SEMINAR_DAY_CLOSED";
	  };

// 日付は変えない（入力に日付を含めない。2026-12-14, Issue #59 で決定）
export async function updateDayEvent(
	db: Db,
	{
		dayEventId,
		input,
		actor,
		now,
	}: { dayEventId: string; input: DayEventInput; actor: Actor; now: Date },
): Promise<UpdateDayEventResult> {
	const today = tokyoDate(now);
	// 全体連絡の編集（services/announcement.ts）と同じく、編集できるかを条件にした1文の UPDATE にし、
	// 書き換えられなかったときの理由を調べる SELECT を batch で一緒に送る。
	// 作成（createDayEvent）と同じく、開催日の行に FOR SHARE のロックは掛けない。休止と同時に来た編集が休止のあとに反映されても、
	// 休止しても予定を残す決まり（2026-12-14, Issue #59 で決定）で許している「休止日に予定がある」状態と同じで、壊れた状態にならないため
	const [updated, found] = await db.batch([
		db
			.update(dayEvents)
			.set({
				startTime: input.startTime,
				endTime: input.endTime,
				title: input.title,
				memo: input.memo,
			})
			.where(
				and(
					eq(dayEvents.id, dayEventId),
					isDayEventDeletableBy(actor),
					isDayEventDayEditable(today),
				),
			)
			.returning({ id: dayEvents.id }),
		db
			.select({
				isPermitted: sql<boolean>`${isDayEventDeletableBy(actor)}`,
				date: seminarDays.date,
			})
			.from(dayEvents)
			.innerJoin(seminarDays, eq(seminarDays.id, dayEvents.seminarDayId))
			.where(eq(dayEvents.id, dayEventId)),
	]);

	if (updated.length > 0) {
		return { ok: true };
	}
	const dayEvent = found[0];
	if (!dayEvent) {
		return { ok: false, reason: "DAY_EVENT_NOT_FOUND" };
	}
	// 他人の予定は、日の状態（過去・休止）より先に断る。他人の予定の日付を知らせないため
	if (!dayEvent.isPermitted) {
		return { ok: false, reason: "FORBIDDEN" };
	}
	if (dayEvent.date < today) {
		return { ok: false, reason: "SEMINAR_DAY_PAST" };
	}
	// 休止。UPDATE のあとに再開が確定して条件を満たして見えるときも、作成と同じく休止を返す
	return { ok: false, reason: "SEMINAR_DAY_CLOSED" };
}

export type DeleteDayEventResult =
	| { ok: true }
	| { ok: false; reason: "DAY_EVENT_NOT_FOUND" | "FORBIDDEN" };

// 削除は予定の行と作成者だけで決まり、間に変わりうる開催日の状態を条件に使わない
export async function deleteDayEvent(
	db: Db,
	{ dayEventId, actor }: { dayEventId: string; actor: Actor },
): Promise<DeleteDayEventResult> {
	const [deleted, found] = await db.batch([
		db
			.delete(dayEvents)
			.where(and(eq(dayEvents.id, dayEventId), isDayEventDeletableBy(actor)))
			.returning({ id: dayEvents.id }),
		db
			.select({ id: dayEvents.id })
			.from(dayEvents)
			.where(eq(dayEvents.id, dayEventId)),
	]);

	if (deleted.length > 0) {
		return { ok: true };
	}
	return {
		ok: false,
		reason: found.length > 0 ? "FORBIDDEN" : "DAY_EVENT_NOT_FOUND",
	};
}
