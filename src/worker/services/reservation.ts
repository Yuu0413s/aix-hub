import { and, eq, inArray, lt, type SQL, sql } from "drizzle-orm";
import { tokyoDate } from "../../shared/date";
import { RESERVER_ROLES } from "../../shared/user-role";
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

// 枠・予約の状態で決まる「予約を受け付けるか」「取り消せるか」の条件は、ここの SQL にだけ書き、
// 書き込み（INSERT / DELETE）と表示（日別の表 routes/days.ts の isReservable / isGuestReservable / isCancelable、マイページ routes/me.ts の isCancelable）の両方で使う。
// 別々に書くと、片方だけ直したときに「押せるのに 409 になる」などのずれが起きるため。
// 「開始したか」（isSlotStarted、マイページ routes/me.ts と日別の表 routes/days.ts の isStarted）は表示でしか使わないが、
// 予約・取消の「開始前」と境界がずれないよう、同じ isNotStarted から作るためここに置く。
// 休止で消す予約（services/seminar-day.ts の updateSeminarDayStatus）と、編集できる枠（services/slot.ts の updateSlot）も、
// 同じ isNotStarted で「開始前」を決める。月のカレンダーの空き枠の数（routes/days.ts の GET /）も、同じ isNotStarted で開始時刻を過ぎた枠を除く。
// 役割の変更で teacher にしたときに消す予約（services/user.ts の updateUserRole）と、卒業にしたときに消す予約
// （services/grade-promotion.ts の executeGradePromotion）は、役割によらない isReservationUpcoming を使う。
// 誰が予約できるか（役割・プロフィール）は shared/user-role.ts の RESERVER_ROLES と middleware/auth.ts の isReserver を共有する。
// 役割は、入口の確認に加えて INSERT でも確かめる（下の createReservation）。
// ゲストを入れられるか（役割・プロフィール）は GUEST_RESERVER_ROLES と isGuestReserver を共有し、役割は入口だけで確かめる（下の createGuestReservation）。
// 枠がすでに埋まっているかは、INSERT では slotId の UNIQUE が、日別の表では予約の有無が決める。
// 枠を閉じる予定と重なるか（isSlotClosedByEvent）も isSlotAcceptingReservation に入れ、予約・ゲストの予約・日別の表で共有する。
// 月のカレンダーの空き枠の数（routes/days.ts の GET /）も同じ isSlotClosedByEvent で閉じた枠を除く

// 枠の開始日時がまだ来ていないか。開催日と開始時刻はタイムゾーンを持たないため、日本時間として読んでから比べる
// （Workers は UTC で動くため、そのまま比べると 9 時間ずれる。設計メモ リスク6）。
// slots と seminarDays を結合したクエリの中で使う。ほかの条件と同じく、全体を括弧で囲む（下の isSlotAcceptingReservation の説明）
export function isNotStarted(now: Date): SQL {
	return sql`((${seminarDays.date} + ${slots.startTime}) at time zone 'Asia/Tokyo' > ${now.toISOString()}::timestamptz)`;
}

// 枠が、枠を閉じる予定（Issue #60）と時間帯が重なっているか。slots を含むクエリの中で使う。
// 枠の行は書き換えず、予約のたびに予定との重なりで決める（db/schema.ts の dayEvents.isClosingSlots の説明）。
// 重なりの不等号は画面の shared/day-event.ts の isSlotOverlappingEvent と同じ（境目が接しているだけなら閉じない）。
// Drizzle の exists() は sql で書いた文を括弧で囲まず、構文エラーになるため、exists (...) を直接書く（isReservationUpcoming と同じ）
export function isSlotClosedByEvent(): SQL {
	return sql`(exists (
		select 1 from ${dayEvents}
		where ${dayEvents.seminarDayId} = ${slots.seminarDayId}
			and ${dayEvents.isClosingSlots}
			and ${dayEvents.startTime} < ${slots.endTime}
			and ${dayEvents.endTime} > ${slots.startTime}
	))`;
}

// 枠が予約を受け付ける状態か（発表の枠・休止でない日・開始前・閉じる予定と重ならない）。すでに予約があるかは含まない。
// slots と seminarDays を結合したクエリの中で使う。
// 条件を返す関数は、ほかの条件と組み合わせても優先順位がずれないよう、全体を括弧で囲む
export function isSlotAcceptingReservation(now: Date): SQL {
	return sql`(${slots.kind} = 'presentation' and ${seminarDays.status} = 'open' and ${isNotStarted(now)} and not ${isSlotClosedByEvent()})`;
}

// 予約する枠の開催日の行を共有ロックする文。予約・ゲストの予約の batch の最初の文にする。
// INSERT の FOR SHARE は、ロックを待ったあとにロックした行（開催日・枠・予約する人）だけを新しい値で確かめ直し、
// 別のテーブル（dayEvents）は文を始めた時点のまま読む（PostgreSQL の READ COMMITTED）。そのため、同時に確定した閉じる予定が
// INSERT の条件から見えず、閉じた枠に予約が入りうる。先にロックだけを取る文を置くと、次の INSERT はロックを取れた後
// （閉じる予定の batch（services/day-event.ts）が確定した後）に始まる新しい文になり、確定した予定が見える（services/slot.ts の updateSlot と同じ形）。
// INSERT のあとに「閉じた枠なら今入れた予約を消す」文を足す案は、入れてから消す形になり返り値の判定が増えるため採らない
function lockSeminarDayOfSlot(db: Db, slotId: string) {
	return db
		.select({ id: seminarDays.id })
		.from(seminarDays)
		.innerJoin(slots, eq(slots.seminarDayId, seminarDays.id))
		.where(eq(slots.id, slotId))
		.for("share", { of: seminarDays });
}

// 枠の開始日時を過ぎたか（開始時刻ちょうども含む）。マイページで「済」になる前の当日の予約を予約中から外すためと、
// 日別の表で開始時刻を過ぎた空き枠に「受付終了」と出すために使う。
// isNotStarted の否定にし、予約・取消の「開始前」と境界がずれないようにする。slots と seminarDays を結合したクエリの中で使う
export function isSlotStarted(now: Date): SQL {
	return sql`(not (${isNotStarted(now)}))`;
}

// actor が予約を取り消せるか。admin はいつでも（done も）取り消せる。
// teacher は自分の予約を持たず、ゲストの予約だけを、いつでも（開始後・done も）取り消せる
// （ゲストの予約は発表回数に数えないので、消しても誰の記録も変わらず、来なかったゲストの予約をあとから消せるようにするため）。
// 本人は、done になっておらず、開始前の予約だけ（発表した記録を本人が消せないようにするため）。
// reservations を含むクエリの中で使う。開始日時は予約の枠から副問い合わせで読むため、slots を結合していなくても使える
export function isReservationCancelableBy(actor: Actor, now: Date): SQL {
	if (actor.role === "admin") {
		return sql`true`;
	}
	if (actor.role === "teacher") {
		// userId is null ではなく guestName で決める。日別の表は予約を left join するため、予約の無い枠（列がすべて NULL）でも
		// userId is null は真になってしまう
		return sql`(${reservations.guestName} is not null)`;
	}
	// is not null が無いと、ゲストの予約（userId が NULL）で NULL = 'id' が NULL になり、日別の表の isCancelable が false ではなく null で返る
	return sql`(${reservations.userId} is not null and ${reservations.userId} = ${actor.id} and ${isReservationUpcoming(now)})`;
}

// 開始前で「済」でない予約か。役割によらない条件がほしい次の2か所で使う。
// - 複数人の予約をまとめて消す処理（卒業）: isReservationCancelableBy の actor を1人に決められず、操作者の admin を渡すと常に真になるため
// - 役割を teacher に変えたときに本人の予約を消す処理（services/user.ts）: isReservationCancelableBy の teacher は「ゲストの予約すべて」を指すため
export function isReservationUpcoming(now: Date): SQL {
	// Drizzle の exists() は sql で書いた文を括弧で囲まず、構文エラーになるため、exists (...) を直接書く
	return sql`(${reservations.status} = 'reserved' and exists (
		select 1 from ${slots} inner join ${seminarDays} on ${seminarDays.id} = ${slots.seminarDayId}
		where ${slots.id} = ${reservations.slotId} and ${isNotStarted(now)}
	))`;
}

// 予約（普通の予約・ゲストの予約）を入れたときに返す形
type CreatedReservation = { id: string; slotId: string; status: "reserved" };

// 枠の予約が入らなかった理由のうち、枠の状態で決まるもの（普通の予約とゲストの予約で共通）
export type SlotRejectionReason =
	| "SLOT_NOT_FOUND"
	| "SLOT_TAKEN"
	| "SLOT_NOT_RESERVABLE";

// 予約が入らなかったときに、枠があるか・受け付けているかを調べる SELECT。INSERT と batch で一緒に送る（通信を1往復で済ませるため）
function findSlotAcceptance(db: Db, slotId: string, now: Date) {
	return db
		.select({
			isAccepting: sql<boolean>`${isSlotAcceptingReservation(now)}`,
		})
		.from(slots)
		.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
		.where(eq(slots.id, slotId));
}

// findSlotAcceptance の結果から、入らなかった理由を決める。
// 受け付けている枠に入らなかったのは、INSERT の時点で予約があった（UNIQUE とぶつかった）とき。
// 「予約が無いなら予約できない枠」と予約の有無から決めると、batch は READ COMMITTED で動くため、
// INSERT と SELECT の間にその予約が取り消されたときに、空いている枠を「予約できない」と返してしまう
function determineSlotRejectionReason(
	slot: { isAccepting: boolean } | undefined,
): SlotRejectionReason {
	if (!slot) {
		return "SLOT_NOT_FOUND";
	}
	return slot.isAccepting ? "SLOT_TAKEN" : "SLOT_NOT_RESERVABLE";
}

export type CreateReservationResult =
	| { ok: true; reservation: CreatedReservation }
	| {
			ok: false;
			reason: SlotRejectionReason | "FORBIDDEN";
	  };

export async function createReservation(
	db: Db,
	{ slotId, userId, now }: { slotId: string; userId: string; now: Date },
): Promise<CreateReservationResult> {
	// 予約できる役割の人か。INSERT と、入らなかった理由の SELECT で同じ条件を使う（別々に書くと、理由が判定とずれるため）
	const isReservingUser = and(
		eq(users.id, userId),
		inArray(users.role, RESERVER_ROLES),
	);
	// 「予約できるか確かめてから入れる」2段階にすると、確かめてから入れるまでの間に別の予約が割り込めるため、
	// 条件に合う枠だけを選んで入れる1文の INSERT にし、二重予約は slotId の UNIQUE（ON CONFLICT）で防ぐ。
	// 入らなかったときの理由を調べる SELECT も batch で一緒に送る（通信を1往復で済ませるため）。
	// 理由はレスポンスの文言を分けるためだけに使い、予約するかどうかの判断には使わない
	const [, inserted, found, reservers] = await db.batch([
		lockSeminarDayOfSlot(db, slotId),
		db
			.insert(reservations)
			// select のビルダーで渡し、Drizzle に「キーの名前と順番が reservations の列と同じか」を確かめさせる
			// （services/seminar-day.ts と同じ理由）。そのため、既定値のある列も省略せずに選ぶ。
			// 列を足したときは、ここと createGuestReservation の INSERT の両方に足す（足りなくても型チェックは通り、実行時に Insert select error になる）
			.select((qb) =>
				qb
					.select({
						id: sql<string>`${createId()}`.as("id"),
						slotId: slots.id,
						userId: sql<string>`${userId}`.as("userId"),
						// ゲストの予約だけが持つ列。普通の予約では NULL にする
						guestName: sql<string | null>`null`.as("guestName"),
						createdById: sql<string | null>`null`.as("createdById"),
						status: sql<"reserved">`'reserved'::"reservationStatus"`.as(
							"status",
						),
						createdAt: sql<Date>`now()`.as("createdAt"),
						updatedAt: sql<Date>`now()`.as("updatedAt"),
					})
					.from(slots)
					.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
					.innerJoin(users, isReservingUser)
					.where(and(eq(slots.id, slotId), isSlotAcceptingReservation(now)))
					// 管理者が同時に休止したとき（services/seminar-day.ts の updateSeminarDayStatus）に、休止日の開始前の枠に予約が残らないよう、
					// 開催日の行に共有ロックを掛ける。ロックが無いと、休止がまだ確定していない間はこの SELECT が「開催中」と読んで予約を入れ、
					// 休止の側もまだ確定していないこの予約を見つけられずに消し残す。
					// - 休止が先なら：休止の確定を待ち、更新後の行で条件を確かめ直す（休止日なので入らない）
					// - 予約が先なら：休止の側がこの予約の確定を待ってから予約を消す
					// 枠の行にも同じ理由で共有ロックを掛ける。管理者が同時に枠の種類を presentation 以外に変えたとき
					// （services/slot.ts の updateSlot）に、その枠に予約が残らないようにするため。
					// 予約する人の行にも同じ理由で共有ロックを掛ける。管理者が同時に teacher に変えたとき
					// （services/user.ts の updateUserRole）に、teacher に開始前の予約が残らないようにするため。
					// 枠を閉じる予定（dayEvents）は、ここで待っても確かめ直されないため、batch の最初の lockSeminarDayOfSlot で待つ
					.for("share", { of: [seminarDays, slots, users] }),
			)
			.onConflictDoNothing({ target: reservations.slotId })
			.returning({
				id: reservations.id,
				slotId: reservations.slotId,
				status: reservations.status,
			}),
		findSlotAcceptance(db, slotId, now),
		db.select({ id: users.id }).from(users).where(isReservingUser),
	]);

	const reservation = inserted[0];
	if (reservation) {
		return {
			ok: true,
			reservation: { ...reservation, status: "reserved" },
		};
	}
	// 入口の確認（requireRole）と同じく、枠の状態より先に確かめる
	if (reservers.length === 0) {
		return { ok: false, reason: "FORBIDDEN" };
	}
	return { ok: false, reason: determineSlotRejectionReason(found[0]) };
}

export type CreateGuestReservationResult =
	| { ok: true; reservation: CreatedReservation }
	| { ok: false; reason: SlotRejectionReason };

// teacher / admin が、ログインできないゲストを空いている発表枠に入れる。
// 条件・二重予約の防ぎ方・ロックは createReservation と同じ（表で押せる枠と、ここで入る枠がずれないようにするため）。
// 操作者の役割は入口（requireRole）だけで確かめ、users の行はロックしない（ほかの管理操作と同じ。役割そのものを変える操作ではないため）
export async function createGuestReservation(
	db: Db,
	{
		slotId,
		guestName,
		createdById,
		now,
	}: { slotId: string; guestName: string; createdById: string; now: Date },
): Promise<CreateGuestReservationResult> {
	// 最初の文で開催日の行をロックする理由は、lockSeminarDayOfSlot の説明のとおり
	const [, inserted, found] = await db.batch([
		lockSeminarDayOfSlot(db, slotId),
		db
			.insert(reservations)
			// 列をすべて定義と同じ順で選ぶ理由と、列を足したときに両方の INSERT を直すことは、createReservation の説明のとおり
			.select((qb) =>
				qb
					.select({
						id: sql<string>`${createId()}`.as("id"),
						slotId: slots.id,
						userId: sql<string | null>`null`.as("userId"),
						guestName: sql<string>`${guestName}`.as("guestName"),
						createdById: sql<string>`${createdById}`.as("createdById"),
						status: sql<"reserved">`'reserved'::"reservationStatus"`.as(
							"status",
						),
						createdAt: sql<Date>`now()`.as("createdAt"),
						updatedAt: sql<Date>`now()`.as("updatedAt"),
					})
					.from(slots)
					.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
					.where(and(eq(slots.id, slotId), isSlotAcceptingReservation(now)))
					// 休止・枠の種類の変更と同時に来たときに、休止日や発表以外の枠に予約が残らないようにする（createReservation と同じ理由）
					.for("share", { of: [seminarDays, slots] }),
			)
			.onConflictDoNothing({ target: reservations.slotId })
			.returning({
				id: reservations.id,
				slotId: reservations.slotId,
				status: reservations.status,
			}),
		findSlotAcceptance(db, slotId, now),
	]);

	const reservation = inserted[0];
	if (reservation) {
		return {
			ok: true,
			reservation: { ...reservation, status: "reserved" },
		};
	}
	return { ok: false, reason: determineSlotRejectionReason(found[0]) };
}

export type CancelReservationResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "RESERVATION_NOT_FOUND"
				| "FORBIDDEN"
				| "RESERVATION_NOT_CANCELABLE";
	  };

export async function cancelReservation(
	db: Db,
	{
		reservationId,
		actor,
		now,
	}: { reservationId: string; actor: Actor; now: Date },
): Promise<CancelReservationResult> {
	// 予約と同じく、取り消せるかを条件にした1文の DELETE にし、消せなかったときの理由を調べる SELECT を batch で一緒に送る
	const [deleted, found] = await db.batch([
		db
			.delete(reservations)
			.where(
				and(
					eq(reservations.id, reservationId),
					isReservationCancelableBy(actor, now),
				),
			)
			.returning({ id: reservations.id }),
		db
			.select({ userId: reservations.userId })
			.from(reservations)
			.where(eq(reservations.id, reservationId)),
	]);

	if (deleted.length > 0) {
		return { ok: true };
	}
	const reservation = found[0];
	if (!reservation) {
		return { ok: false, reason: "RESERVATION_NOT_FOUND" };
	}
	// 本人の予約なら、権限はあるが状態（開始後・done）で取り消せない。他人の予約なら権限が無い
	return {
		ok: false,
		reason:
			reservation.userId === actor.id
				? "RESERVATION_NOT_CANCELABLE"
				: "FORBIDDEN",
	};
}

// 開催日が今日（日本時間）より前の reserved を done にし、done にした件数を返す。
// reserved だけを対象にするため、何度実行しても結果が同じになり、Cron が失敗した翌晩にも追いつける
export async function markPastReservationsDone(
	db: Db,
	now: Date,
): Promise<number> {
	const updated = await db
		.update(reservations)
		.set({ status: "done" })
		.where(
			and(
				eq(reservations.status, "reserved"),
				inArray(
					reservations.slotId,
					db
						.select({ id: slots.id })
						.from(slots)
						.innerJoin(seminarDays, eq(seminarDays.id, slots.seminarDayId))
						.where(lt(seminarDays.date, tokyoDate(now))),
				),
			),
		)
		.returning({ id: reservations.id });
	return updated.length;
}
