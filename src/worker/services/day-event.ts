import {
	and,
	asc,
	eq,
	exists,
	inArray,
	notExists,
	notInArray,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { tokyoDate } from "../../shared/date";
import type { Grade } from "../../shared/grade";
import { DAY_EVENT_WRITER_ROLES, type UserRole } from "../../shared/user-role";
import type { Db } from "../db/client";
import { createId } from "../db/id";
import {
	dayEvents,
	reservations,
	seminarDays,
	slots,
	users,
} from "../db/schema";
import type { Actor } from "./actor";
import { isNotStarted } from "./reservation";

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
	// 重なる枠を閉じるか（Issue #60）
	isClosingSlots: boolean;
	// 閉じる時間帯にある予約のうち、取り消すと了承したもの。閉じない予定では空（shared/schemas.ts で確かめる）
	cancelReservationIds: string[];
};

// 閉じる時間帯にある、取り消すと了承していない予約（確認の 409 で画面に返す）。時刻は HH:MM
export type ConflictReservation = {
	id: string;
	startTime: string;
	endTime: string;
	guestName: string | null;
	displayName: string | null;
	grade: Grade | null;
};

// 閉じる予定を保存できなかった理由のうち、予約で決まるもの（作成・編集で共通）
type ClosingRejection =
	| { ok: false; reason: "DAY_EVENT_RESERVATION_STARTED" }
	| {
			ok: false;
			reason: "DAY_EVENT_RESERVATION_CONFLICT";
			reservations: ConflictReservation[];
	  };

export type CreateDayEventResult =
	| { ok: true; id: string; cancelledReservationCount: number }
	| {
			ok: false;
			reason:
				| "SEMINAR_DAY_PAST"
				| "SEMINAR_DAY_NOT_FOUND"
				| "SEMINAR_DAY_CLOSED";
	  }
	| ClosingRejection;

// ---- 枠を閉じる予定（Issue #60）の保存に使う条件 ----
// isTargetDay は予定の開催日を選ぶ seminarDays の条件。slots と seminarDays を結合した副問い合わせの中で使う

type ClosingRange = { isTargetDay: SQL; startTime: string; endTime: string };

// 枠が閉じる時間帯に重なるか。不等号は services/reservation.ts の isSlotClosedByEvent と同じ（境目が接しているだけなら重ならない）
function isSlotInClosingRange({ startTime, endTime }: ClosingRange): SQL {
	return sql`(${slots.startTime} < ${endTime}::time and ${slots.endTime} > ${startTime}::time)`;
}

// 対象の開催日の、閉じる時間帯に重なる枠の id（副問い合わせ）
function findOverlappingSlotIds(db: Db, range: ClosingRange) {
	return db
		.select({ id: slots.id })
		.from(slots)
		.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
		.where(and(range.isTargetDay, isSlotInClosingRange(range)));
}

// 閉じる時間帯に重なる枠の予約を探す副問い合わせ（closingReservations の別名で読む）。
// 取消の DELETE も reservations を使うため、外側の行と読み違えないよう別名を付ける
// （内側の条件は外側の行を参照しないため、別名が無くても結果は同じ）
const closingReservations = alias(reservations, "closingReservations");

function findReservationsInClosingRange(
	db: Db,
	range: ClosingRange,
	extraCondition?: SQL,
) {
	return db
		.select({ id: closingReservations.id })
		.from(closingReservations)
		.innerJoin(slots, eq(slots.id, closingReservations.slotId))
		.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
		.where(and(range.isTargetDay, isSlotInClosingRange(range), extraCondition));
}

// 閉じる時間帯の予約をすべて取り消すと了承済みか。次の予約が1つも無いこと:
// 実施済み（done）・開始後の予約（了承していても取り消さない。発表の記録を消さないため。2026-12-15, Issue #60 で決定）と、
// cancelReservationIds に無い予約（確認のあとに入った予約など）。
// notInArray は空の配列なら true になり、すべての予約が「了承していない」になる
function isClosingConfirmed(
	db: Db,
	range: ClosingRange,
	{ cancelReservationIds, now }: { cancelReservationIds: string[]; now: Date },
): SQL {
	return notExists(
		findReservationsInClosingRange(
			db,
			range,
			or(
				eq(closingReservations.status, "done"),
				sql`not ${isNotStarted(now)}`,
				notInArray(closingReservations.id, cancelReservationIds),
			),
		),
	);
}

// 閉じる時間帯の予約が1つも残っていないか（状態・開始時刻・id を問わない）。保存の条件に使う。
// 保存の条件を isClosingConfirmed にしないのは、取消の DELETE と保存の間に予約の取消（services/reservation.ts の cancelReservation。
// 開催日の行をロックしない）が確定できるため。了承済みの予約 A と了承の後に入った予約 B があると DELETE は何も消さず、
// その直後に B が取り消されると isClosingConfirmed が真になり、A を残したまま閉じてしまう。
// ユーザーの削除・学年の更新で予約が消える場合も同じ
function isClosingRangeVacant(db: Db, range: ClosingRange): SQL {
	return notExists(findReservationsInClosingRange(db, range));
}

// 閉じる時間帯の予約の一覧（保存されなかった理由を決めるための SELECT）。枠の開始時刻の順
function findClosingReservations(db: Db, range: ClosingRange, now: Date) {
	return db
		.select({
			id: reservations.id,
			startTime: slots.startTime,
			endTime: slots.endTime,
			guestName: reservations.guestName,
			// ゲストの予約は userId が無く、users との結合が当たらないため NULL になる（日別の表と同じ）
			displayName: users.displayName,
			grade: users.grade,
			isStarted: sql<boolean>`(${reservations.status} = 'done' or not ${isNotStarted(now)})`,
		})
		.from(reservations)
		.innerJoin(slots, eq(slots.id, reservations.slotId))
		.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
		.leftJoin(users, eq(users.id, reservations.userId))
		.where(and(range.isTargetDay, isSlotInClosingRange(range)))
		.orderBy(asc(slots.startTime));
}

// 閉じる予定が保存されなかったときの、予約で決まる理由。開始後・実施済みを、了承していない予約より先に返す
// （了承しても取り消せないため、確認のダイアログを出しても先へ進めないため）
function determineClosingRejection(
	rows: Awaited<ReturnType<typeof findClosingReservations>>,
): ClosingRejection {
	if (rows.some((row) => row.isStarted)) {
		return { ok: false, reason: "DAY_EVENT_RESERVATION_STARTED" };
	}
	return {
		ok: false,
		reason: "DAY_EVENT_RESERVATION_CONFLICT",
		reservations: rows.map((row) => ({
			id: row.id,
			// DB の time は 13:30:00 で返るため、日別の表と同じ HH:MM にそろえる
			startTime: row.startTime.slice(0, 5),
			endTime: row.endTime.slice(0, 5),
			guestName: row.guestName,
			displayName: row.displayName,
			grade: row.grade,
		})),
	};
}

// 閉じる時間帯の予約を、了承済みのときだけ取り消す DELETE。了承済みなら、重なる枠に開始後・実施済みの予約は無く、
// 残る予約はすべて cancelReservationIds にあると条件で決まっているため、開始前かどうかを別に確かめなくてよい。
// isEditable は「予定を保存できる条件」（作成は開催日の条件に含まれるため無し、編集は予定を編集できるか）
function deleteConfirmedReservations(
	db: Db,
	range: ClosingRange,
	confirmation: { cancelReservationIds: string[]; now: Date },
	isEditable?: SQL,
) {
	return db
		.delete(reservations)
		.where(
			and(
				inArray(reservations.slotId, findOverlappingSlotIds(db, range)),
				isClosingConfirmed(db, range, confirmation),
				isEditable,
			),
		)
		.returning({ id: reservations.id });
}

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

	const isOpenTargetDay = and(
		eq(seminarDays.date, date),
		eq(seminarDays.status, "open"),
	) as SQL;
	// 開催中の行を選んで入れる1文の INSERT。extraCondition は閉じる予定のときの「閉じる時間帯に予約が残っていない」
	const insertDayEvent = (extraCondition?: SQL) =>
		db
			.insert(dayEvents)
			// select のビルダーで渡し、Drizzle に「キーの名前と順番が dayEvents の列と同じか」を確かめさせる（services/reservation.ts と同じ理由）。
			// そのため、既定値のある列も省略せずに選ぶ（順番が違うと実行時に Insert select error になり、型チェックでは見つからない）。
			// 値の型は、INSERT ... SELECT では列の型から決まらず text になるため、time と boolean は明示する
			.select((qb) =>
				qb
					.select({
						id: sql<string>`${createId()}`.as("id"),
						seminarDayId: seminarDays.id,
						startTime: sql<string>`${input.startTime}::time`.as("startTime"),
						endTime: sql<string>`${input.endTime}::time`.as("endTime"),
						title: sql<string>`${input.title}::text`.as("title"),
						memo: sql<string | null>`${input.memo}::text`.as("memo"),
						isClosingSlots: sql<boolean>`${input.isClosingSlots}::boolean`.as(
							"isClosingSlots",
						),
						authorId: sql<string>`${authorId}::text`.as("authorId"),
						createdAt: sql<Date>`now()`.as("createdAt"),
						updatedAt: sql<Date>`now()`.as("updatedAt"),
					})
					.from(seminarDays)
					.where(and(isOpenTargetDay, extraCondition)),
			)
			.returning({ id: dayEvents.id });
	// 入らなかったときの理由を調べる。理由は応答の文言を分けるためだけに使い、入れるかどうかの判断には使わない
	const findDay = db
		.select({ status: seminarDays.status })
		.from(seminarDays)
		.where(eq(seminarDays.date, date));

	if (!input.isClosingSlots) {
		// 閉じない予定は枠の予約できる状態を狭めないため、ロックも予約の確認もしない（ロックを取ると、予約とぶつからない保存まで
		// 予約の batch と待ち合うため）。予約（services/reservation.ts）と違い FOR SHARE のロックも掛けない。
		// 休止と同時に来て予定が休止日に残っても、休止しても予定を残す決まり（2026-12-14, Issue #59 で決定）で許している状態と同じで、
		// 壊れた状態にならないため。batch は READ COMMITTED のため、理由の SELECT は INSERT とは別の時点を読む
		const [inserted, found] = await db.batch([insertDayEvent(), findDay]);
		const created = inserted[0];
		if (created) {
			return { ok: true, id: created.id, cancelledReservationCount: 0 };
		}
		if (found.length === 0) {
			return { ok: false, reason: "SEMINAR_DAY_NOT_FOUND" };
		}
		// 行が休止なら休止。INSERT のあとに再開が確定して open に見えるときも、INSERT の時点では休止だったとみなして同じ理由を返す
		return { ok: false, reason: "SEMINAR_DAY_CLOSED" };
	}

	const range: ClosingRange = {
		isTargetDay: isOpenTargetDay,
		startTime: input.startTime,
		endTime: input.endTime,
	};
	const confirmation = {
		cancelReservationIds: input.cancelReservationIds,
		now,
	};
	// neon-http は途中の結果で分岐できない（設計メモ リスク1）ため、条件を入れた文を並べて1つの batch（トランザクション）で送る。
	// UPDATE の結果を使う1文（データ変更 CTE）にしないのは、1つの文の中では文の開始時点のデータしか見えず、
	// ロックを待って確定した予約が見えないため（services/slot.ts と同じ理由）
	const [, , deleted, inserted, found, closingRows] = await db.batch([
		// 1. 開催日の行のロック。予約の batch（services/reservation.ts の lockSeminarDayOfSlot）と順番を決める。
		//    予約が先なら、その確定を待ってから次の文で予約を見つけて 409 にする。予定が先なら、予約の側が確定を待ってから閉じた枠を見つけて断る。
		//    status の条件は付けない。休止中の日を条件で外すと行をロックできず、ロックと次の文の間に再開（services/seminar-day.ts）が確定すると、
		//    以降の文が開いた日をロックなしで読み、その間に来た予約が待たされずに閉じた枠に残るため。
		//    休止もこのロックを待つため、取消と保存の間に休止が確定して「予約を消したのに予定は保存されない」ことは起きない
		db
			.select({ id: seminarDays.id })
			.from(seminarDays)
			.where(eq(seminarDays.date, date))
			.for("update"),
		// 2. その日の枠の行のロック。取消と保存の間に枠の時刻の編集（services/slot.ts の updateSlot。開催日の行をロックしない）が確定して、
		//    了承済みの予約だけを消したあとに予約のある枠が閉じる時間帯に入り、保存されずに予約だけが消えるのを防ぐ。
		//    時間帯の外の枠も編集で中に入りうるため、その日の枠をすべてロックする。
		//    1 と1つの文にしないのは、枠の無い日では結合の結果が0行になり、開催日もロックできないため
		db
			.select({ id: slots.id })
			.from(slots)
			.where(
				inArray(
					slots.seminarDayId,
					db
						.select({ id: seminarDays.id })
						.from(seminarDays)
						.where(eq(seminarDays.date, date)),
				),
			)
			.for("update"),
		// 3. 了承済みなら取り消す。了承していない予約が1つでもあれば何も消さない
		deleteConfirmedReservations(db, range, confirmation),
		// 4. 閉じる時間帯に予約が1つも残っていなければ保存する（3 が全部消したあとなら真、何も消さなかったなら偽）
		insertDayEvent(isClosingRangeVacant(db, range)),
		// 5. 保存されなかったときの理由
		findDay,
		findClosingReservations(db, range, now),
	]);

	const created = inserted[0];
	if (created) {
		return {
			ok: true,
			id: created.id,
			cancelledReservationCount: deleted.length,
		};
	}
	const day = found[0];
	if (!day) {
		return { ok: false, reason: "SEMINAR_DAY_NOT_FOUND" };
	}
	// 1 のロックで、batch の間は開催日の状態が変わらない
	if (day.status === "closed") {
		return { ok: false, reason: "SEMINAR_DAY_CLOSED" };
	}
	return determineClosingRejection(closingRows);
}

export type UpdateDayEventResult =
	| { ok: true; cancelledReservationCount: number }
	| {
			ok: false;
			reason:
				| "DAY_EVENT_NOT_FOUND"
				| "FORBIDDEN"
				| "SEMINAR_DAY_PAST"
				| "SEMINAR_DAY_CLOSED";
	  }
	| ClosingRejection;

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
	// 「閉じる」で保存できるのは、今の役割が teacher / admin の人だけ。入れた本人は役割が student に変わっても自分の予定を編集できる
	// （isDayEventDeletableBy）ため、絞らないと student がほかの人の予約を取り消せる（2026-12-15, Issue #60 で決定）。
	// 「閉じない」のままの編集と削除は今までどおりできる。閉じる時間帯を広げるときだけ絞る案は、広げたかの判定が増えるため採らない。
	// 役割はリクエストを受けた時点のもので確かめる。処理の途中の役割の変更には対応しない（2026-12-16, Issue #60 で決定）。
	// 無い予定は今の編集と同じく 404 にするため、予定の有無を見てから理由を決める
	if (input.isClosingSlots && !isDayEventWriterRole(actor.role)) {
		const found = await db
			.select({ id: dayEvents.id })
			.from(dayEvents)
			.where(eq(dayEvents.id, dayEventId));
		return {
			ok: false,
			reason: found.length > 0 ? "FORBIDDEN" : "DAY_EVENT_NOT_FOUND",
		};
	}

	// 全体連絡の編集（services/announcement.ts）と同じく、編集できるかを条件にした1文の UPDATE にし、
	// 書き換えられなかったときの理由を調べる SELECT を batch で一緒に送る
	const isEditableEvent = and(
		eq(dayEvents.id, dayEventId),
		isDayEventDeletableBy(actor),
		isDayEventDayEditable(today),
	) as SQL;
	const updateDayEventRow = (extraCondition?: SQL) =>
		db
			.update(dayEvents)
			.set({
				startTime: input.startTime,
				endTime: input.endTime,
				title: input.title,
				memo: input.memo,
				isClosingSlots: input.isClosingSlots,
			})
			.where(and(isEditableEvent, extraCondition))
			.returning({ id: dayEvents.id });
	const findDayEvent = db
		.select({
			isPermitted: sql<boolean>`${isDayEventDeletableBy(actor)}`,
			date: seminarDays.date,
			status: seminarDays.status,
		})
		.from(dayEvents)
		.innerJoin(seminarDays, eq(seminarDays.id, dayEvents.seminarDayId))
		.where(eq(dayEvents.id, dayEventId));

	// 理由の順は、予定が無い → 権限が無い → 過去 → 休止。閉じる予定では、その後ろに予約で決まる理由が続く
	type FoundDayEvent = Awaited<typeof findDayEvent>[number] | undefined;
	function determineRejection(dayEvent: FoundDayEvent) {
		if (!dayEvent) {
			return { ok: false, reason: "DAY_EVENT_NOT_FOUND" } as const;
		}
		// 他人の予定は、日の状態（過去・休止）や予約より先に断る。他人の予定の日付や、その時間帯の予約の有無を知らせないため
		if (!dayEvent.isPermitted) {
			return { ok: false, reason: "FORBIDDEN" } as const;
		}
		if (dayEvent.date < today) {
			return { ok: false, reason: "SEMINAR_DAY_PAST" } as const;
		}
		return null;
	}

	if (!input.isClosingSlots) {
		// 閉じない予定（閉じる予定を「閉じない」に変えるときも）は、枠を開くだけで予約を消さないため、ロックも予約の確認もしない。
		// 作成（createDayEvent）と同じく、開催日の行に FOR SHARE のロックは掛けない。休止と同時に来た編集が休止のあとに反映されても、
		// 休止しても予定を残す決まり（2026-12-14, Issue #59 で決定）で許している「休止日に予定がある」状態と同じで、壊れた状態にならないため
		const [updated, found] = await db.batch([
			updateDayEventRow(),
			findDayEvent,
		]);
		if (updated.length > 0) {
			return { ok: true, cancelledReservationCount: 0 };
		}
		// 休止。UPDATE のあとに再開が確定して条件を満たして見えるときも、作成と同じく休止を返す
		return (
			determineRejection(found[0]) ?? {
				ok: false,
				reason: "SEMINAR_DAY_CLOSED",
			}
		);
	}

	// 予定の開催日。編集では日付を変えないため、予定の行の開催日を読む
	const range: ClosingRange = {
		isTargetDay: sql`${seminarDays.id} = (select ${dayEvents.seminarDayId} from ${dayEvents} where ${dayEvents.id} = ${dayEventId})`,
		startTime: input.startTime,
		endTime: input.endTime,
	};
	// 取消の DELETE は reservations が対象のため、予定を編集できるかは予定の行の副問い合わせで確かめる。
	// 外の行と結び付かない副問い合わせのため、予定の行の UPDATE の条件には使わない（使うと dayEvents の全行が対象になる。UPDATE は isEditableEvent）
	const isEditableEventExisting = exists(
		db.select({ id: dayEvents.id }).from(dayEvents).where(isEditableEvent),
	);
	// 文の並びと理由は createDayEvent の閉じる予定と同じ
	const [, , deleted, updated, found, closingRows] = await db.batch([
		// 1. 予定と開催日の行のロック。予定の行もロックするのは、取消と保存の間に同じ予定が別のリクエストで削除・編集されて、
		//    予約だけが消えるのを防ぐため
		db
			.select({ id: dayEvents.id })
			.from(dayEvents)
			.innerJoin(seminarDays, eq(seminarDays.id, dayEvents.seminarDayId))
			.where(eq(dayEvents.id, dayEventId))
			.for("update", { of: [dayEvents, seminarDays] }),
		// 2. その日の枠の行のロック
		db
			.select({ id: slots.id })
			.from(slots)
			.where(
				inArray(
					slots.seminarDayId,
					db
						.select({ id: dayEvents.seminarDayId })
						.from(dayEvents)
						.where(eq(dayEvents.id, dayEventId)),
				),
			)
			.for("update"),
		// 3. 了承済みで、予定を編集できるときだけ取り消す
		deleteConfirmedReservations(
			db,
			range,
			{ cancelReservationIds: input.cancelReservationIds, now },
			isEditableEventExisting,
		),
		// 4. 閉じる時間帯に予約が1つも残っていなければ保存する
		updateDayEventRow(isClosingRangeVacant(db, range)),
		// 5. 保存されなかったときの理由
		findDayEvent,
		findClosingReservations(db, range, now),
	]);

	if (updated.length > 0) {
		return { ok: true, cancelledReservationCount: deleted.length };
	}
	const dayEvent = found[0];
	const rejection = determineRejection(dayEvent);
	if (rejection) {
		return rejection;
	}
	// 1 のロックで、batch の間は開催日の状態が変わらない
	if (dayEvent?.status === "closed") {
		return { ok: false, reason: "SEMINAR_DAY_CLOSED" };
	}
	return determineClosingRejection(closingRows);
}

function isDayEventWriterRole(role: UserRole) {
	return (DAY_EVENT_WRITER_ROLES as readonly UserRole[]).includes(role);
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
